// Job revisions, change detection and verification state — the PURE part.
//
// Owner spec 2026-12-25 ("Daily & Weekly Job Verification + Automatic Change
// Tracking"). Database side: lib/job-revision-server.
//
// Model
// ─────
// Every job may carry `_v` (absent on historical jobs, which read as revision 0):
//   rev        current business revision. Advances on every MEANINGFUL change.
//   snap       the tracked fields, normalized, as of `rev`. Lets the server see
//              a change made OUTSIDE the tracked write paths (a script, Atlas,
//              another app) and record it, instead of trusting it silently.
//   dailyRev   revision the daily reviewer verified (+ dailyBy/dailyAt).
//   weeklyRev  revision the weekly verification (the existing V / approvals)
//              was given at (+ weeklyBy/weeklyAt). A job with approvals but no
//              weeklyRev is a historical V and reads as verified at revision 0.
//   fieldRevs  per change group, the last revision that changed it — so the
//              table can filter "amount changed since verification" in Mongo.
//
// A verification is CURRENT only while its revision equals `rev`. Revisions
// only ever go up, so changing a value and changing it back still leaves the
// verification stale — returning to an old value never restores approval.
//
// Two kinds of tracked fields:
//   advancing   money, tech, provider, location, status, date — a change
//               advances the revision and so invalidates verification;
//   logged      address, customer name/phone, invoice number, notes, the
//               tracking flag — recorded in the history, but they do not
//               invalidate verification (the nightly ScanPay invoice link, a
//               note, a phone-number typo are not reasons to re-verify money).
// Everything else (jobDateNormalized, statusCanonical, invoiceLinked*, the
// approvals list itself, _v) is technical or verification metadata.

export type FieldKind = "money" | "text" | "bool";
export type ChangeGroup = "amount" | "tip" | "parts" | "payment" | "technician" | "provider" | "location" | "status_date" | "other";

export interface TrackedField {
  key: string;
  label: string;
  kind: FieldKind;
  group: ChangeGroup;
  /** Advances the revision (invalidates verification). False = history only. */
  advances: boolean;
  /** Shown as a financial change in the history (money fields). */
  financial: boolean;
}

const money = (key: string, label: string, group: ChangeGroup): TrackedField =>
  ({ key, label, kind: "money", group, advances: true, financial: true });

export const TRACKED_FIELDS: readonly TrackedField[] = [
  money("totalAmount", "Job amount", "amount"),
  money("tipsCard", "Tip (card)", "tip"),
  money("tipsFinance", "Tip (finance)", "tip"),
  money("tipsCompanyCash", "Tip (company cash)", "tip"),
  money("tipsCheck", "Tip (check)", "tip"),
  money("techParts", "Tech parts", "parts"),
  money("companyParts", "Company parts", "parts"),
  money("lmParts", "LM parts", "parts"),
  money("techPaidCash", "Paid — tech cash", "payment"),
  money("totalPaidCard", "Paid — card", "payment"),
  money("totalPaidCompanyCheck", "Paid — company check", "payment"),
  money("totalPaidFinance", "Paid — finance", "payment"),
  money("totalPaidCompanyCash", "Paid — company cash", "payment"),
  money("lmCash", "LM cash", "payment"),
  money("lmCheck", "LM check", "payment"),
  { key: "tech", label: "Technician", kind: "text", group: "technician", advances: true, financial: false },
  { key: "provider", label: "Provider", kind: "text", group: "provider", advances: true, financial: false },
  { key: "location", label: "Location (Area Manager)", kind: "text", group: "location", advances: true, financial: false },
  { key: "status", label: "Status", kind: "text", group: "status_date", advances: true, financial: false },
  { key: "date", label: "Job date", kind: "text", group: "status_date", advances: true, financial: false },
  { key: "address", label: "Address", kind: "text", group: "other", advances: false, financial: false },
  { key: "clientName", label: "Customer name", kind: "text", group: "other", advances: false, financial: false },
  { key: "clientPhoneNumber", label: "Customer phone", kind: "text", group: "other", advances: false, financial: false },
  { key: "invoiceNumber", label: "Invoice number", kind: "text", group: "other", advances: false, financial: false },
  { key: "notes", label: "Notes", kind: "text", group: "other", advances: false, financial: false },
  { key: "needTracking", label: "Needs tracking", kind: "bool", group: "other", advances: false, financial: false },
];

export const FIELD_BY_KEY: ReadonlyMap<string, TrackedField> = new Map(TRACKED_FIELDS.map((f) => [f.key, f]));

export const GROUP_LABEL: Record<ChangeGroup, string> = {
  amount: "Amount", tip: "Tip", parts: "Parts", payment: "Payment method",
  technician: "Technician", provider: "Provider", location: "Area Manager / location",
  status_date: "Status / date", other: "Other",
};

/** Groups that can advance the revision (the "changed field" filters). */
export const ADVANCING_GROUPS: readonly ChangeGroup[] =
  [...new Set(TRACKED_FIELDS.filter((f) => f.advances).map((f) => f.group))];

/** Fields the browser may never write: verification metadata and derived views. */
export const PROTECTED_KEYS = ["_v", "_verify", "_reason", "_preview", "_source"] as const;

export type Snapshot = Record<string, number | string | boolean>;

/**
 * One value, normalized so that a save with no real change is a no-op:
 * "1568" and 1568 are the same amount, "" and 0 are both nothing, and
 * surrounding whitespace is not a change.
 */
export function normalizeValue(kind: FieldKind, v: unknown): number | string | boolean {
  if (kind === "money") {
    const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/[$,\s]/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }
  if (kind === "bool") return v === true || v === "true" || v === 1 || v === "1";
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

export function snapshotOf(doc: Record<string, unknown>): Snapshot {
  const s: Snapshot = {};
  for (const f of TRACKED_FIELDS) s[f.key] = normalizeValue(f.kind, doc[f.key]);
  return s;
}

export function snapshotsEqual(a: Snapshot | null | undefined, b: Snapshot | null | undefined): boolean {
  if (!a || !b) return false;
  return TRACKED_FIELDS.every((f) => a[f.key] === b[f.key]);
}

export interface FieldChange {
  field: string;
  label: string;
  group: ChangeGroup;
  financial: boolean;
  advances: boolean;
  from: number | string | boolean;
  to: number | string | boolean;
}

/** The real differences between two snapshots, in TRACKED_FIELDS order. */
export function diffSnapshots(before: Snapshot, after: Snapshot): FieldChange[] {
  const out: FieldChange[] = [];
  for (const f of TRACKED_FIELDS) {
    if (before[f.key] === after[f.key]) continue;
    out.push({ field: f.key, label: f.label, group: f.group, financial: f.financial, advances: f.advances, from: before[f.key], to: after[f.key] });
  }
  return out;
}

/** What a proposed `$set` would change. Untracked keys are ignored here. */
export function diffUpdate(current: Record<string, unknown>, set: Record<string, unknown>): FieldChange[] {
  const before = snapshotOf(current);
  const after = snapshotOf({ ...current, ...set });
  return diffSnapshots(before, after);
}

/* ── Stored metadata and derived state ─────────────────────────────────── */

export interface VerifyMeta {
  rev: number;
  snap?: Snapshot;
  dailyRev?: number;
  dailyBy?: string;
  dailyById?: string | null;
  dailyAt?: string;
  weeklyRev?: number;
  weeklyBy?: string;
  weeklyById?: string | null;
  weeklyAt?: string;
  fieldRevs?: Partial<Record<ChangeGroup, number>>;
  /** Set when the job is verified (daily or weekly) for the first time, so a
   *  later undo does not make it look never-checked. */
  everVerified?: boolean;
  /** Corrections: changes made AFTER the job was verified (owner 2026-12-25).
   *  Kept on the job so the table can flag the row without another query. */
  corr?: CorrectionMeta;
}

export interface CorrectionMeta {
  count: number;
  lastAt: string;
  lastBy: string | null;
  lastSource: string;
  /** Exactly what the latest correction changed, old → new. */
  lastChanges: FieldChange[];
}

/** Has this job ever been verified (daily, weekly V, or a historical V)? */
export function wasEverVerified(doc: Record<string, unknown>): boolean {
  const v = (doc["_v"] ?? null) as VerifyMeta | null;
  return !!v?.everVerified || typeof v?.dailyRev === "number" || typeof v?.weeklyRev === "number" || hasApprovals(doc);
}

/** Sources whose changes are NOT corrections: the nightly invoice auto-link
 *  only fills an empty invoice number — no person changed the job. */
export function isCorrectionSource(source: string): boolean {
  return source !== "scanpay-auto-link";
}

export type VerifyStatus =
  | "not_verified"
  | "daily_current"
  | "daily_stale"
  | "weekly_current"
  | "weekly_stale";

export const STATUS_LABEL: Record<VerifyStatus, string> = {
  not_verified: "Not verified",
  daily_current: "Daily verified — unchanged",
  daily_stale: "Changed after daily verification",
  weekly_current: "Weekly verified",
  weekly_stale: "Changed after weekly verification",
};

/** Compact per-row view sent to the table instead of `_v`. */
export interface VerifyView {
  rev: number;
  status: VerifyStatus;
  /** Changed outside the tracked write paths since the last snapshot; the
   *  next server read records it. Treated as changed — never as verified. */
  pendingExternal: boolean;
  daily: { rev: number; by: string | null; at: string | null; current: boolean } | null;
  weekly: { rev: number; by: string | null; at: string | null; current: boolean; legacy: boolean } | null;
  /** Revisions since the verification that is shown (0 when current). */
  changesSinceDaily: number;
  changesSinceWeekly: number;
  /** "Correction made": changed after it was verified. Null when never. */
  correction: { count: number; at: string | null; by: string | null; source: string; changes: FieldChange[]; pending: boolean } | null;
}

export function hasApprovals(doc: Record<string, unknown>): boolean {
  const a = doc["approvals"];
  if (Array.isArray(a)) return a.some((x) => String(x ?? "").trim());
  return typeof a === "string" && a.trim().length > 0;
}

export function deriveVerify(doc: Record<string, unknown>): VerifyView {
  const v = (doc["_v"] ?? null) as VerifyMeta | null;
  const storedRev = v?.rev ?? 0;
  const pendingExternal = !!v?.snap && !snapshotsEqual(v.snap, snapshotOf(doc));
  // An unrecorded outside change is one more change than we have on file.
  const rev = storedRev + (pendingExternal ? 1 : 0);

  const daily = v && typeof v.dailyRev === "number"
    ? { rev: v.dailyRev, by: v.dailyBy ?? null, at: v.dailyAt ?? null, current: v.dailyRev === rev }
    : null;
  const approved = hasApprovals(doc);
  const weekly = approved
    ? (() => {
        const wr = typeof v?.weeklyRev === "number" ? v.weeklyRev : 0;
        return { rev: wr, by: v?.weeklyBy ?? null, at: v?.weeklyAt ?? null, current: wr === rev, legacy: typeof v?.weeklyRev !== "number" };
      })()
    : null;

  const status: VerifyStatus =
    weekly?.current ? "weekly_current"
    : weekly ? "weekly_stale"
    : daily?.current ? "daily_current"
    : daily ? "daily_stale"
    : "not_verified";

  // An outside change to a verified job is a correction too — shown at once,
  // recorded on the next server read.
  const pendingCorr = pendingExternal && wasEverVerified(doc)
    ? diffSnapshots(v!.snap!, snapshotOf(doc)) : null;
  const corr = v?.corr;
  const correction = pendingCorr
    ? { count: (corr?.count ?? 0) + 1, at: null, by: null, source: "external", changes: pendingCorr, pending: true }
    : corr && corr.count > 0
      ? { count: corr.count, at: corr.lastAt, by: corr.lastBy, source: corr.lastSource, changes: corr.lastChanges ?? [], pending: false }
      : null;

  return {
    rev, status, pendingExternal, daily, weekly,
    changesSinceDaily: daily ? rev - daily.rev : 0,
    changesSinceWeekly: weekly ? rev - weekly.rev : 0,
    correction,
  };
}

/** Is this job currently verified (daily or weekly) — i.e. does a manual
 *  financial change to it need a reason? */
export function isCurrentlyVerified(view: VerifyView): boolean {
  return !!(view.daily?.current || view.weekly?.current);
}

/** Bulk weekly eligibility (spec §10), from the stored state. */
export function bulkWeeklyEligible(view: VerifyView): boolean {
  return !view.pendingExternal && !!view.daily?.current && !view.weekly?.current;
}

/* ── Mongo filters over the stored state (for the table and the cards) ── */

const REV = { $ifNull: ["$_v.rev", 0] };
const DAILY = { $ifNull: ["$_v.dailyRev", -1] };
const HAS_V = { $gt: [{ $size: { $cond: [{ $isArray: "$approvals" }, "$approvals", []] } }, 0] };
const WEEKLY = { $cond: [HAS_V, { $ifNull: ["$_v.weeklyRev", 0] }, -1] };

export const VERIFY_FILTERS = {
  never_daily: { $expr: { $eq: [DAILY, -1] } },
  daily_current: { $expr: { $eq: [DAILY, REV] } },
  daily_stale: { $expr: { $and: [{ $gte: [DAILY, 0] }, { $lt: [DAILY, REV] }] } },
  weekly_current: { $expr: { $and: [HAS_V, { $eq: [WEEKLY, REV] }] } },
  weekly_stale: { $expr: { $and: [HAS_V, { $lt: [WEEKLY, REV] }] } },
  remaining_weekly: { $expr: { $not: [{ $and: [HAS_V, { $eq: [WEEKLY, REV] }] }] } },
  corrected: { "_v.corr.count": { $gt: 0 } },
  bulk_eligible: { $expr: { $and: [{ $eq: [DAILY, REV] }, { $not: [{ $and: [HAS_V, { $eq: [WEEKLY, REV] }] }] }] } },
} as const;
export type VerifyFilterKey = keyof typeof VERIFY_FILTERS;

/** Jobs where `group` changed after the job's latest verification. */
export function changedGroupFilter(group: ChangeGroup): Record<string, unknown> {
  const base = { $max: [DAILY, WEEKLY] };
  return { $expr: { $and: [{ $gte: [base, 0] }, { $gt: [{ $ifNull: [`$_v.fieldRevs.${group}`, -1] }, base] }] } };
}

/* ── Who may do what (spec §11) — the single rule the API applies ───── */

export type VerifyAction = "daily" | "weekly" | "bulk-weekly" | "history";

/** Permissions each verification action needs, ALL of them. The weekly
 *  verification is the existing V, so it stays under "Approve jobs". */
export const VERIFY_ACTION_PERMS: Record<VerifyAction, readonly string[]> = {
  daily: ["crm:jobs:verify_daily"],
  weekly: ["crm:jobs:approve"],
  "bulk-weekly": ["crm:jobs:verify_bulk", "crm:jobs:approve"],
  history: ["crm:jobs:history"],
};

/** The first permission the holder lacks for `action`, or null when allowed. */
export function missingVerifyPermission(held: readonly string[] | null | undefined, action: VerifyAction): string | null {
  const have = new Set(held ?? []);
  return VERIFY_ACTION_PERMS[action].find((p) => !have.has(p)) ?? null;
}
