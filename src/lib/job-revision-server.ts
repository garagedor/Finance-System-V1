import "server-only";
import { ObjectId, type ClientSession, type Db, type MongoClient } from "mongodb";
import { getMongoClient } from "@/lib/mongo";
import {
  PROTECTED_KEYS, TRACKED_FIELDS, VERIFY_FILTERS,
  bulkWeeklyEligible, deriveVerify, isCorrectionSource, wasEverVerified, diffSnapshots, diffUpdate, isCurrentlyVerified,
  snapshotOf, snapshotsEqual,
  type ChangeGroup, type FieldChange, type Snapshot, type VerifyMeta, type VerifyView,
} from "@/lib/job-revision";

// Database side of job revisions and verification (rules: lib/job-revision).
//
// Every tracked write goes through here, so the revision, the snapshot and the
// immutable history record are written together in ONE transaction, guarded by
// a compare-and-set on the revision: two writers (an editor and a reviewer, or
// two editors) can never both win against the same revision. The loser
// re-reads and retries (edits) or is refused (verification of a stale view).

export const JOB_DB = "ag";
export const JOB_COLL = "Job";
/** Immutable history. Insert-only: no code path updates or deletes it. */
export const AUDIT_COLL = "job_audit";

export interface JobCtx { client: MongoClient; db: Db }

let indexesReady: Promise<void> | null = null;

export async function jobCtx(): Promise<JobCtx> {
  const client = await getMongoClient();
  const ctx = { client, db: client.db(JOB_DB) };
  // Additive and idempotent: creating an index that exists is a no-op.
  indexesReady ??= ensureJobAuditIndexes(ctx.db).catch((e) => { indexesReady = null; throw e; });
  await indexesReady;
  return ctx;
}

/** Who did it. `null` = no authenticated person (a system process or an
 *  outside write) — never a made-up name. */
export type Actor = { userId: string | null; name: string } | null;

export type ChangeSource =
  | "crm-ui"               // Jobs table edit
  | "crm-ui-create"
  | "crm-ui-delete"
  | "weekly-verify"        // the V (approvals)
  | "bulk-weekly-verify"
  | "daily-verify"
  | "scanpay-invoice-link" // a person linking an invoice on the Invoice links page
  | "scanpay-auto-link"    // the nightly invoice → job auto-link
  | "scanpay-action"       // owner ScanPay actions (create / link invoice)
  | "external";            // changed outside every tracked path (script, Atlas, another app)

export type AuditType = "created" | "changed" | "logged" | "external" | "deleted" | "verify_daily" | "unverify_daily" | "verify_weekly" | "unverify_weekly";

export interface AuditEvent {
  _id: string;
  jobId: string;
  type: AuditType;
  fromRev: number;
  toRev: number;
  changes: FieldChange[];
  actor: Actor;
  source: ChangeSource;
  reason: string | null;
  at: string;
  /** deleted only: the job as it was. */
  snapshot?: Snapshot;
  /** A change made after the job was verified (a correction). */
  correction?: boolean;
}

const newEventId = (jobId: string) => `${jobId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;

export async function ensureJobAuditIndexes(db: Db): Promise<void> {
  await db.collection(AUDIT_COLL).createIndex({ jobId: 1, at: 1 });
}

export function jobIdFilter(id: string): Record<string, unknown> {
  return /^[0-9a-fA-F]{24}$/.test(id) ? { $or: [{ _id: new ObjectId(id) }, { _id: id }] } : { _id: id };
}

type JobDoc = Record<string, unknown> & { _id: unknown; _v?: VerifyMeta };

async function loadJob(ctx: JobCtx, jobId: string, session?: ClientSession): Promise<JobDoc | null> {
  return ctx.db.collection(JOB_COLL).findOne(jobIdFilter(jobId) as never, { session }) as Promise<JobDoc | null>;
}

/** The CAS filter: this exact job, still at the revision we read. */
function casFilter(doc: JobDoc): Record<string, unknown> {
  const rev = doc._v?.rev;
  return typeof rev === "number" ? { _id: doc._id, "_v.rev": rev } : { _id: doc._id, "_v.rev": { $exists: false } };
}

async function inTx<T>(ctx: JobCtx, fn: (s: ClientSession) => Promise<T>): Promise<T> {
  const session = ctx.client.startSession();
  try {
    let out: T | undefined;
    await session.withTransaction(async () => { out = await fn(session); });
    return out as T;
  } finally {
    await session.endSession();
  }
}

class CasLost extends Error {}

/** The correction bookkeeping for a change to `doc`, or null if it is not one. */
function correctionUpdate(doc: JobDoc, changes: FieldChange[], actor: Actor, source: ChangeSource, at: string) {
  if (!changes.length || !isCorrectionSource(source) || !wasEverVerified(doc)) return null;
  return {
    set: {
      "_v.corr.lastAt": at, "_v.corr.lastBy": actor?.name ?? null, "_v.corr.lastSource": source,
      "_v.corr.lastChanges": changes,
    },
    inc: { "_v.corr.count": 1 },
  };
}

function revFields(newRev: number, snap: Snapshot, changes: FieldChange[]): Record<string, unknown> {
  const set: Record<string, unknown> = { "_v.rev": newRev, "_v.snap": snap };
  for (const g of new Set(changes.filter((c) => c.advances).map((c) => c.group))) set[`_v.fieldRevs.${g as ChangeGroup}`] = newRev;
  return set;
}

/**
 * Record a change made OUTSIDE the tracked paths. Only possible once a job has
 * a snapshot (its first tracked write or verification); before that there is
 * no baseline to compare with. Returns the job as it now stands.
 */
export async function reconcileExternal(ctx: JobCtx, doc: JobDoc): Promise<JobDoc> {
  const v = doc._v;
  if (!v?.snap) return doc;
  const now = snapshotOf(doc);
  if (snapshotsEqual(v.snap, now)) return doc;
  const changes = diffSnapshots(v.snap, now);
  const advancing = changes.some((c) => c.advances);
  const newRev = v.rev + (advancing ? 1 : 0);
  const at = new Date().toISOString();
  const corr = correctionUpdate(doc, changes, null, "external", at);
  try {
    await inTx(ctx, async (s) => {
      const r = await ctx.db.collection(JOB_COLL).updateOne(casFilter(doc) as never, {
        $set: { ...revFields(newRev, now, changes), ...(corr?.set ?? {}) },
        ...(corr ? { $inc: corr.inc } : {}),
      }, { session: s });
      if (r.matchedCount !== 1) throw new CasLost();
      await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
        _id: newEventId(String(doc._id)), jobId: String(doc._id), type: "external",
        fromRev: v.rev, toRev: newRev, changes, actor: null, source: "external", reason: null,
        at, ...(corr ? { correction: true } : {}),
      }, { session: s });
    });
  } catch (e) {
    if (!(e instanceof CasLost)) throw e;
    // Someone else recorded it (or changed it again) first — use their result.
  }
  return (await loadJob(ctx, String(doc._id))) ?? doc;
}

/** Remove keys the browser must never write (verification metadata). */
export function stripProtected(input: Record<string, unknown>): Record<string, unknown> {
  const out = { ...input };
  for (const k of PROTECTED_KEYS) delete out[k];
  delete out._id; delete out.id;
  return out;
}

export type UpdateResult =
  | { ok: true; changes: FieldChange[]; rev: number; doc: JobDoc; preview?: boolean; requiresReason: boolean }
  | { ok: false; code: "not_found" | "reason_required" | "conflict" | "precondition"; error: string; changes?: FieldChange[] };

/**
 * Apply `set` to a job and record what really changed.
 *  · no tracked field changes → a plain write, no revision, no history;
 *  · only history-only fields  → history record, revision unchanged;
 *  · an advancing field        → revision +1, verification goes stale.
 * `requireReasonIfVerified`: a manual financial change to a job that is
 * currently verified must say why (spec §7). `preview` computes, writes nothing.
 */
export async function trackedUpdate(ctx: JobCtx, args: {
  jobId: string;
  set: Record<string, unknown>;
  actor: Actor;
  source: ChangeSource;
  reason?: string | null;
  requireReasonIfVerified?: boolean;
  preview?: boolean;
  /** Extra condition the job must still meet (e.g. "invoiceNumber is empty"). */
  precondition?: Record<string, unknown>;
}): Promise<UpdateResult> {
  const set = stripProtected(args.set);
  const reason = (args.reason ?? "").trim() || null;
  for (let attempt = 0; attempt < 4; attempt++) {
    let doc = await loadJob(ctx, args.jobId);
    if (!doc) return { ok: false, code: "not_found", error: "Job not found" };
    if (!args.preview) doc = await reconcileExternal(ctx, doc);

    const changes = diffUpdate(doc, set);
    const view = deriveVerify(doc);
    const requiresReason = !!args.requireReasonIfVerified && changes.some((c) => c.financial) && isCurrentlyVerified(view);
    if (args.preview) return { ok: true, preview: true, changes, rev: view.rev, doc, requiresReason };
    if (requiresReason && !reason) {
      return { ok: false, code: "reason_required", error: "This job is verified. Give a reason for changing its amounts.", changes };
    }

    const coll = ctx.db.collection(JOB_COLL);
    if (changes.length === 0) {
      // Nothing tracked moves: write as before, leave the revision alone.
      const filter = args.precondition ? { _id: doc._id, ...args.precondition } : { _id: doc._id };
      if (Object.keys(set).length) {
        const r = await coll.updateOne(filter as never, { $set: set });
        if (args.precondition && r.matchedCount !== 1) return { ok: false, code: "precondition", error: "The job no longer meets the condition for this change." };
      }
      return { ok: true, changes, rev: view.rev, doc: (await loadJob(ctx, args.jobId)) ?? doc, requiresReason: false };
    }

    const fromRev = doc._v?.rev ?? 0;
    const advancing = changes.some((c) => c.advances);
    const toRev = fromRev + (advancing ? 1 : 0);
    const snap = snapshotOf({ ...doc, ...set });
    const at = new Date().toISOString();
    const corr = correctionUpdate(doc, changes, args.actor, args.source, at);
    try {
      await inTx(ctx, async (s) => {
        const filter = { ...casFilter(doc!), ...(args.precondition ?? {}) };
        const r = await coll.updateOne(filter as never, {
          $set: { ...set, ...revFields(toRev, snap, changes), ...(corr?.set ?? {}) },
          ...(corr ? { $inc: corr.inc } : {}),
        }, { session: s });
        if (r.matchedCount !== 1) throw new CasLost();
        await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
          _id: newEventId(String(doc!._id)), jobId: String(doc!._id), type: advancing ? "changed" : "logged",
          fromRev, toRev, changes, actor: args.actor, source: args.source, reason, at,
          ...(corr ? { correction: true } : {}),
        }, { session: s });
      });
    } catch (e) {
      if (!(e instanceof CasLost)) throw e;
      if (args.precondition) {
        const again = await coll.findOne({ _id: doc._id, ...args.precondition } as never);
        if (!again) return { ok: false, code: "precondition", error: "The job no longer meets the condition for this change." };
      }
      continue; // revision moved under us — re-read and re-diff
    }
    return { ok: true, changes, rev: toRev, doc: (await loadJob(ctx, args.jobId)) ?? doc, requiresReason: false };
  }
  return { ok: false, code: "conflict", error: "The job kept changing while saving. Reload and try again." };
}

/** Insert a new job at revision 1 with a "created" history record. */
export async function trackedInsert(ctx: JobCtx, doc: Record<string, unknown>, actor: Actor, source: ChangeSource): Promise<JobDoc> {
  const clean = stripProtected(doc);
  if (doc._id !== undefined && doc._id !== null && doc._id !== "") clean._id = doc._id;
  const snap = snapshotOf(clean);
  const empty = snapshotOf({});
  const changes = diffSnapshots(empty, snap);
  const fieldRevs: Partial<Record<ChangeGroup, number>> = {};
  for (const c of changes) if (c.advances) fieldRevs[c.group] = 1;
  const full = { ...clean, _v: { rev: 1, snap, fieldRevs } satisfies VerifyMeta };
  return inTx(ctx, async (s) => {
    const r = await ctx.db.collection(JOB_COLL).insertOne(full as never, { session: s });
    const id = String(r.insertedId);
    await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
      _id: newEventId(id), jobId: id, type: "created", fromRev: 0, toRev: 1, changes, actor, source, reason: null,
      at: new Date().toISOString(),
    }, { session: s });
    return { ...full, _id: r.insertedId } as JobDoc;
  });
}

/** Delete a job; the history keeps a record of what it was. */
export async function trackedDelete(ctx: JobCtx, jobId: string, actor: Actor, source: ChangeSource): Promise<boolean> {
  const doc = await loadJob(ctx, jobId);
  if (!doc) return false;
  return inTx(ctx, async (s) => {
    const r = await ctx.db.collection(JOB_COLL).deleteOne({ _id: doc._id } as never, { session: s });
    if (r.deletedCount !== 1) return false;
    const rev = doc._v?.rev ?? 0;
    await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
      _id: newEventId(String(doc._id)), jobId: String(doc._id), type: "deleted", fromRev: rev, toRev: rev,
      changes: [], actor, source, reason: null, at: new Date().toISOString(), snapshot: snapshotOf(doc),
    }, { session: s });
    return true;
  });
}

export type VerifyResult =
  | { ok: true; view: VerifyView }
  | { ok: false; code: "not_found" | "stale" | "no_actor"; error: string; currentRev?: number };

/**
 * Daily verification of the revision the reviewer SAW (`expectedRev`). If the
 * job changed since — through any path — it is refused, never approved stale.
 * Does not touch the weekly verification.
 */
export async function verifyDaily(ctx: JobCtx, jobId: string, expectedRev: number, actor: Actor): Promise<VerifyResult> {
  if (!actor?.name) return { ok: false, code: "no_actor", error: "No authenticated reviewer." };
  let doc = await loadJob(ctx, jobId);
  if (!doc) return { ok: false, code: "not_found", error: "Job not found" };
  doc = await reconcileExternal(ctx, doc);
  const view = deriveVerify(doc);
  if (view.rev !== expectedRev) {
    return { ok: false, code: "stale", error: "This job changed since you loaded it. Review the new version and verify again.", currentRev: view.rev };
  }
  const at = new Date().toISOString();
  try {
    await inTx(ctx, async (s) => {
      const set: Record<string, unknown> = {
        "_v.rev": view.rev, "_v.dailyRev": view.rev, "_v.dailyBy": actor.name, "_v.dailyById": actor.userId, "_v.dailyAt": at,
        "_v.everVerified": true,
      };
      if (!doc!._v?.snap) set["_v.snap"] = snapshotOf(doc!);
      const r = await ctx.db.collection(JOB_COLL).updateOne(casFilter(doc!) as never, { $set: set }, { session: s });
      if (r.matchedCount !== 1) throw new CasLost();
      await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
        _id: newEventId(String(doc!._id)), jobId: String(doc!._id), type: "verify_daily", fromRev: view.rev, toRev: view.rev,
        changes: [], actor, source: "daily-verify", reason: null, at,
      }, { session: s });
    });
  } catch (e) {
    if (!(e instanceof CasLost)) throw e;
    const now = await loadJob(ctx, jobId);
    return { ok: false, code: "stale", error: "This job changed while you were verifying it. Review the new version and verify again.", currentRev: now ? deriveVerify(now).rev : undefined };
  }
  const after = await loadJob(ctx, jobId);
  return { ok: true, view: deriveVerify(after ?? doc) };
}

/**
 * Undo the CURRENT daily verification (a mistaken click, or the reviewer
 * changed their mind). The earlier verify event stays in the history; an
 * "unverify_daily" event records who took it back. Only a verification that
 * is still current can be undone — a stale one is already not counting.
 */
export async function unverifyDaily(ctx: JobCtx, jobId: string, actor: Actor): Promise<VerifyResult> {
  if (!actor?.name) return { ok: false, code: "no_actor", error: "No authenticated reviewer." };
  let doc = await loadJob(ctx, jobId);
  if (!doc) return { ok: false, code: "not_found", error: "Job not found" };
  doc = await reconcileExternal(ctx, doc);
  const view = deriveVerify(doc);
  if (!view.daily?.current) {
    return { ok: false, code: "stale", error: "This job has no current daily verification to undo.", currentRev: view.rev };
  }
  const at = new Date().toISOString();
  try {
    await inTx(ctx, async (s) => {
      const r = await ctx.db.collection(JOB_COLL).updateOne(casFilter(doc!) as never, {
        $unset: { "_v.dailyRev": "", "_v.dailyBy": "", "_v.dailyById": "", "_v.dailyAt": "" },
      }, { session: s });
      if (r.matchedCount !== 1) throw new CasLost();
      await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
        _id: newEventId(String(doc!._id)), jobId: String(doc!._id), type: "unverify_daily", fromRev: view.rev, toRev: view.rev,
        changes: [], actor, source: "daily-verify", reason: null, at,
      }, { session: s });
    });
  } catch (e) {
    if (!(e instanceof CasLost)) throw e;
    return { ok: false, code: "stale", error: "This job changed while you were undoing. Reload and try again." };
  }
  const after = await loadJob(ctx, jobId);
  return { ok: true, view: deriveVerify(after ?? doc) };
}

/**
 * Weekly verification = the existing V. `on` adds the reviewer's own name to
 * `approvals` (exactly what the V button always did) and records the revision
 * it was given at; `off` removes their name. `expectedRev` (when given) must
 * still be current.
 */
export async function setWeekly(ctx: JobCtx, args: {
  jobId: string; on: boolean; actor: Actor; expectedRev?: number | null; source?: ChangeSource;
}): Promise<VerifyResult> {
  const actor = args.actor;
  if (!actor?.name) return { ok: false, code: "no_actor", error: "No authenticated reviewer." };
  let doc = await loadJob(ctx, args.jobId);
  if (!doc) return { ok: false, code: "not_found", error: "Job not found" };
  doc = await reconcileExternal(ctx, doc);
  const view = deriveVerify(doc);
  if (args.on && typeof args.expectedRev === "number" && view.rev !== args.expectedRev) {
    return { ok: false, code: "stale", error: "This job changed since you loaded it. Review the new version and verify again.", currentRev: view.rev };
  }
  const at = new Date().toISOString();
  try {
    await inTx(ctx, async (s) => {
      const coll = ctx.db.collection(JOB_COLL);
      const current = Array.isArray(doc!.approvals) ? (doc!.approvals as unknown[]).map((x) => String(x).trim()).filter(Boolean) : [];
      const approvals = args.on ? [...new Set([...current, actor.name])] : current.filter((n) => n !== actor.name);
      const set: Record<string, unknown> = { approvals };
      if (args.on) {
        Object.assign(set, { "_v.rev": view.rev, "_v.weeklyRev": view.rev, "_v.weeklyBy": actor.name, "_v.weeklyById": actor.userId, "_v.weeklyAt": at, "_v.everVerified": true });
        if (!doc!._v?.snap) set["_v.snap"] = snapshotOf(doc!);
      }
      const r = await coll.updateOne(casFilter(doc!) as never, { $set: set }, { session: s });
      if (r.matchedCount !== 1) throw new CasLost();
      await ctx.db.collection<AuditEvent>(AUDIT_COLL).insertOne({
        _id: newEventId(String(doc!._id)), jobId: String(doc!._id), type: args.on ? "verify_weekly" : "unverify_weekly",
        fromRev: view.rev, toRev: view.rev, changes: [], actor, source: args.source ?? "weekly-verify", reason: null, at,
      }, { session: s });
    });
  } catch (e) {
    if (!(e instanceof CasLost)) throw e;
    return { ok: false, code: "stale", error: "This job changed while you were verifying it. Reload and try again." };
  }
  const after = await loadJob(ctx, args.jobId);
  return { ok: true, view: deriveVerify(after ?? doc) };
}

/* ── Bulk weekly verification (spec §10) ─────────────────────────────── */

export interface BulkCandidate { id: string; rev: number }
export interface BulkSummary {
  verified: string[];
  skippedChanged: string[];
  alreadyVerified: string[];
  failed: { id: string; error: string }[];
}

/** The eligible jobs inside `scope` (the table's own filter), as the server sees them now. */
export async function bulkWeeklyCandidates(ctx: JobCtx, scope: Record<string, unknown>): Promise<BulkCandidate[]> {
  const docs = await ctx.db.collection(JOB_COLL)
    .find({ $and: [scope, VERIFY_FILTERS.bulk_eligible] } as never)
    .project({ _v: 1, approvals: 1, ...Object.fromEntries(TRACKED_FIELDS.map((f) => [f.key, 1])) })
    .toArray() as JobDoc[];
  return docs.map((d) => ({ d, v: deriveVerify(d) }))
    .filter(({ v }) => bulkWeeklyEligible(v))
    .map(({ d, v }) => ({ id: String(d._id), rev: v.rev }));
}

/**
 * Weekly-verify the jobs the reviewer CONFIRMED, each re-checked here: still
 * in scope, still daily-verified at the same revision, not already weekly
 * verified. Anything that moved is skipped and reported, never approved.
 */
export async function bulkWeeklyVerify(ctx: JobCtx, args: {
  scope: Record<string, unknown>; confirmed: BulkCandidate[]; actor: Actor;
}): Promise<BulkSummary> {
  const out: BulkSummary = { verified: [], skippedChanged: [], alreadyVerified: [], failed: [] };
  const coll = ctx.db.collection(JOB_COLL);
  for (const c of args.confirmed) {
    try {
      let doc = await coll.findOne({ $and: [jobIdFilter(c.id), args.scope] } as never) as JobDoc | null;
      if (!doc) { out.failed.push({ id: c.id, error: "Not in the selected range any more" }); continue; }
      doc = await reconcileExternal(ctx, doc);
      const v = deriveVerify(doc);
      if (v.weekly?.current) { out.alreadyVerified.push(c.id); continue; }
      if (v.rev !== c.rev || !bulkWeeklyEligible(v)) { out.skippedChanged.push(c.id); continue; }
      const r = await setWeekly(ctx, { jobId: c.id, on: true, actor: args.actor, expectedRev: c.rev, source: "bulk-weekly-verify" });
      if (r.ok) out.verified.push(c.id);
      else if (r.code === "stale") out.skippedChanged.push(c.id);
      else out.failed.push({ id: c.id, error: r.error });
    } catch (e) {
      out.failed.push({ id: c.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** Record outside changes for every job in scope that has drifted (summary/cron). */
export async function reconcileScope(ctx: JobCtx, scope: Record<string, unknown>, limit = 5000): Promise<number> {
  const docs = await ctx.db.collection(JOB_COLL)
    .find({ $and: [scope, { "_v.snap": { $exists: true } }] } as never)
    .project({ _v: 1, approvals: 1, ...Object.fromEntries(TRACKED_FIELDS.map((f) => [f.key, 1])) })
    .limit(limit).toArray() as JobDoc[];
  let n = 0;
  for (const d of docs) {
    if (d._v?.snap && !snapshotsEqual(d._v.snap, snapshotOf(d))) {
      const full = await loadJob(ctx, String(d._id));
      if (full) { await reconcileExternal(ctx, full); n++; }
    }
  }
  return n;
}

export async function jobHistory(ctx: JobCtx, jobId: string): Promise<AuditEvent[]> {
  return ctx.db.collection<AuditEvent>(AUDIT_COLL).find({ jobId }).sort({ at: 1, _id: 1 }).toArray();
}

export type { FieldChange };
