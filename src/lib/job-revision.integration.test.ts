// Acceptance tests for Daily & Weekly Job Verification + Change Tracking
// (owner spec 2026-12-25, §14). Runs against a real in-memory MongoDB replica
// set so the transactions and compare-and-set guards are the real ones.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoClient, ObjectId } from "mongodb";
import {
  AUDIT_COLL, JOB_COLL, bulkWeeklyCandidates, bulkWeeklyVerify, jobHistory, reconcileExternal,
  setWeekly, trackedDelete, trackedInsert, trackedUpdate, verifyDaily, type JobCtx,
} from "./job-revision-server.ts";
import { VERIFY_FILTERS, changedGroupFilter, deriveVerify } from "./job-revision.ts";
import { jobDisputeInputs } from "./dispute-charge.ts";

let rs: MongoMemoryReplSet;
let client: MongoClient;
let ctx: JobCtx;
const roy = { userId: "u-roy", name: "roy" };
const office = { userId: "u-malik", name: "malik" };

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  client = new MongoClient(rs.getUri());
  await client.connect();
  ctx = { client, db: client.db("ag_test") };
  await ctx.db.createCollection(JOB_COLL);
  await ctx.db.createCollection(AUDIT_COLL);
});
after(async () => { await client.close(); await rs.stop(); });

const base = () => ({
  date: "2026-12-21", status: "Closed", tech: "Ofek", provider: "AV", location: "Chicago", address: "1 Test St",
  totalPaidCard: 1000, tipsCard: 100, techParts: 200, totalPaidCompanyCash: 0, approvals: [] as string[],
});
const fresh = async (over: Record<string, unknown> = {}) => String((await trackedInsert(ctx, { ...base(), ...over }, office, "crm-ui-create"))._id);
const view = async (id: string) => deriveVerify((await ctx.db.collection(JOB_COLL).findOne({ _id: new ObjectId(id) }))!);
const edit = (id: string, set: Record<string, unknown>, extra: Partial<Parameters<typeof trackedUpdate>[1]> = {}) =>
  trackedUpdate(ctx, { jobId: id, set, actor: office, source: "crm-ui", requireReasonIfVerified: true, ...extra });

test("1. a new job is not daily verified", async () => {
  const id = await fresh();
  const v = await view(id);
  assert.equal(v.status, "not_verified");
  assert.equal(v.daily, null);
  assert.equal(v.rev, 1);
  const h = await jobHistory(ctx, id);
  assert.equal(h[0].type, "created");
  assert.equal(h[0].actor?.name, "malik");
});

test("2+3. daily verification records the reviewer and does not weekly-verify", async () => {
  const id = await fresh();
  const r = await verifyDaily(ctx, id, 1, roy);
  assert.ok(r.ok);
  const v = await view(id);
  assert.equal(v.status, "daily_current");
  assert.equal(v.daily?.by, "roy");
  assert.equal(v.weekly, null, "daily must not set the weekly V");
  const doc = await ctx.db.collection(JOB_COLL).findOne({ _id: new ObjectId(id) });
  assert.deepEqual(doc!.approvals, []);
  const ev = (await jobHistory(ctx, id)).find((e) => e.type === "verify_daily")!;
  assert.equal(ev.actor?.userId, "u-roy");
});

test("4. an unchanged daily-verified job is eligible for bulk weekly", async () => {
  const id = await fresh({ address: "4 Eligible Rd" });
  await verifyDaily(ctx, id, 1, roy);
  const c = await bulkWeeklyCandidates(ctx, { address: "4 Eligible Rd" });
  assert.deepEqual(c, [{ id, rev: 1 }]);
});

for (const [n, field, value] of [["5", "totalPaidCard", 1200], ["6", "tipsCard", 50], ["7", "totalPaidCompanyCash", 1000]] as const) {
  test(`${n}. changing ${field} invalidates current verification`, async () => {
    const id = await fresh();
    await verifyDaily(ctx, id, 1, roy);
    const r = await edit(id, { [field]: value }, { reason: "customer paid differently" });
    assert.ok(r.ok);
    const v = await view(id);
    assert.equal(v.status, "daily_stale");
    assert.equal(v.rev, 2);
    assert.equal(v.daily?.rev, 1, "the old verification is kept, just not current");
  });
}

test("7b. payment method switch (card → company cash) is one event with both fields", async () => {
  const id = await fresh();
  const r = await edit(id, { totalPaidCard: 0, totalPaidCompanyCash: 1000 });
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.changes.map((c) => [c.field, c.from, c.to]), [["totalPaidCard", 1000, 0], ["totalPaidCompanyCash", 0, 1000]]);
});

test("8. several fields in one save are one grouped event", async () => {
  const id = await fresh();
  await edit(id, { totalPaidCard: 1500, tipsCard: 150, techParts: 250, tech: "Kfir", notes: "redo" });
  const h = await jobHistory(ctx, id);
  const ev = h.filter((e) => e.type === "changed");
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].changes.map((c) => c.field).sort(), ["notes", "techParts", "tech", "tipsCard", "totalPaidCard"].sort());
  assert.equal(ev[0].fromRev, 1);
  assert.equal(ev[0].toRev, 2);
});

test("9. reverting a value does not restore verification", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await edit(id, { totalPaidCard: 900 }, { reason: "typo" });
  await edit(id, { totalPaidCard: 1000 });
  const v = await view(id);
  assert.equal(v.rev, 3);
  assert.equal(v.status, "daily_stale");
});

test("10. saving identical values (even as strings) changes nothing", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  const r = await edit(id, { totalPaidCard: "1000", tipsCard: "100.00", tech: " Ofek ", status: "Closed" });
  assert.ok(r.ok);
  assert.equal(r.ok && r.changes.length, 0);
  const v = await view(id);
  assert.equal(v.status, "daily_current");
  assert.equal((await jobHistory(ctx, id)).filter((e) => e.type === "changed").length, 0);
});

test("11. technical fields do not invalidate verification", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await edit(id, { jobDateNormalized: new Date("2026-12-21"), statusCanonical: "Closed", invoiceLinkedAt: "2026-12-22" });
  assert.equal((await view(id)).status, "daily_current");
});

test("11b. history-only fields are recorded but keep verification", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await trackedUpdate(ctx, { jobId: id, set: { invoiceNumber: "IN-1" }, actor: null, source: "scanpay-auto-link" });
  const v = await view(id);
  assert.equal(v.status, "daily_current");
  const ev = (await jobHistory(ctx, id)).find((e) => e.type === "logged")!;
  assert.equal(ev.source, "scanpay-auto-link");
  assert.equal(ev.actor, null, "no person is invented for a system change");
});

test("12. re-verification keeps the full history", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await edit(id, { tipsCard: 0 }, { reason: "tip refunded" });
  await verifyDaily(ctx, id, 2, roy);
  const types = (await jobHistory(ctx, id)).map((e) => e.type);
  assert.deepEqual(types, ["created", "verify_daily", "changed", "verify_daily"]);
  assert.equal((await view(id)).status, "daily_current");
});

test("13. a change after weekly verification is flagged", async () => {
  const id = await fresh();
  const w = await setWeekly(ctx, { jobId: id, on: true, actor: roy, expectedRev: 1 });
  assert.ok(w.ok);
  assert.equal((await view(id)).status, "weekly_current");
  const doc = await ctx.db.collection(JOB_COLL).findOne({ _id: new ObjectId(id) });
  assert.deepEqual(doc!.approvals, ["roy"], "the V still writes the approver's name, as before");
  const blocked = await edit(id, { totalPaidCard: 10 });
  assert.equal(!blocked.ok && blocked.code, "reason_required");
  await edit(id, { totalPaidCard: 10 }, { reason: "partial refund" });
  const v = await view(id);
  assert.equal(v.status, "weekly_stale");
  assert.equal(v.changesSinceWeekly, 1);
  const flagged = await ctx.db.collection(JOB_COLL).countDocuments({ $and: [{ _id: new ObjectId(id) }, VERIFY_FILTERS.weekly_stale] } as never);
  assert.equal(flagged, 1);
  const byAmount = await ctx.db.collection(JOB_COLL).countDocuments({ $and: [{ _id: new ObjectId(id) }, changedGroupFilter("payment")] } as never);
  assert.equal(byAmount, 1, "filterable by changed field");
});

test("16. bulk weekly excludes changed jobs and reports them", async () => {
  const tag = { address: "16 Bulk Ave" };
  const a = await fresh(tag), b = await fresh(tag), c = await fresh(tag), d = await fresh(tag);
  for (const id of [a, b, c]) await verifyDaily(ctx, id, 1, roy);
  // d never daily-verified; c changes after the reviewer saw the list.
  const confirmed = await bulkWeeklyCandidates(ctx, tag);
  assert.deepEqual(confirmed.map((x) => x.id).sort(), [a, b, c].sort());
  await edit(c, { totalPaidCard: 5 }, { reason: "test" });
  await setWeekly(ctx, { jobId: b, on: true, actor: roy, expectedRev: 1 });
  const s = await bulkWeeklyVerify(ctx, { scope: tag, confirmed, actor: roy });
  assert.deepEqual(s.verified, [a]);
  assert.deepEqual(s.alreadyVerified, [b]);
  assert.deepEqual(s.skippedChanged, [c]);
  assert.equal((await view(d)).weekly, null, "never-daily job untouched");
  assert.equal((await view(c)).weekly, null, "changed job not approved");
});

test("17. concurrent edit and verification cannot approve a stale revision", async () => {
  const id = await fresh();
  // Reviewer loaded revision 1; an editor saves first.
  await edit(id, { tipsCard: 5 });
  const r = await verifyDaily(ctx, id, 1, roy);
  assert.equal(!r.ok && r.code, "stale");
  // Truly simultaneous: many edits and verifications racing on one revision.
  const id2 = await fresh();
  const results = await Promise.all([
    ...Array.from({ length: 5 }, (_, i) => edit(id2, { tipsCard: 200 + i })),
    ...Array.from({ length: 5 }, () => verifyDaily(ctx, id2, 1, roy)),
  ]);
  const v = await view(id2);
  const verifiedOk = results.slice(5).filter((x) => x.ok).length;
  if (v.daily) {
    // Any verification that landed was for a revision that really existed, and
    // every later edit moved the job past it.
    assert.ok(v.daily.rev <= v.rev);
    if (v.daily.current) assert.equal(v.rev, v.daily.rev);
  }
  const revs = (await jobHistory(ctx, id2)).filter((e) => e.type === "changed").map((e) => e.toRev);
  assert.deepEqual(revs, [...revs].sort((x, y) => x - y), "revisions strictly increase");
  assert.equal(new Set(revs).size, revs.length, "no two edits share a revision");
  assert.ok(verifiedOk <= 5);
});

test("18. outside changes are detected, recorded without an invented actor, and invalidate", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await ctx.db.collection(JOB_COLL).updateOne({ _id: new ObjectId(id) }, { $set: { totalPaidCard: 999 } });
  assert.equal((await view(id)).status, "daily_stale", "seen as changed before it is even recorded");
  const doc = await ctx.db.collection(JOB_COLL).findOne({ _id: new ObjectId(id) });
  await reconcileExternal(ctx, doc as never);
  const ev = (await jobHistory(ctx, id)).find((e) => e.type === "external")!;
  assert.equal(ev.actor, null);
  assert.equal(ev.source, "external");
  assert.deepEqual(ev.changes.map((c) => [c.field, c.from, c.to]), [["totalPaidCard", 1000, 999]]);
  const v = await view(id);
  assert.equal(v.rev, 2);
  assert.equal(v.pendingExternal, false);
});

test("19. historical jobs (no tracking data) stay compatible", async () => {
  const legacyV = await ctx.db.collection(JOB_COLL).insertOne({ ...base(), approvals: ["roy"] });
  const legacy = await ctx.db.collection(JOB_COLL).insertOne({ ...base(), totalPaidCard: "1000" });
  assert.equal((await view(String(legacyV.insertedId))).status, "weekly_current", "an old V still reads as verified");
  assert.equal((await view(String(legacy.insertedId))).status, "not_verified", "never retro-marked as daily verified");
  // First tracked edit on an old V'd job flags it.
  await edit(String(legacyV.insertedId), { totalPaidCard: 1 }, { reason: "correction" });
  assert.equal((await view(String(legacyV.insertedId))).status, "weekly_stale");
  // A no-op save on a legacy job creates no history.
  const r = await edit(String(legacy.insertedId), { totalPaidCard: 1000 });
  assert.equal(r.ok && r.changes.length, 0);
});

test("20. the tracking metadata never reaches the money calculations", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  const doc = await ctx.db.collection(JOB_COLL).findOne({ _id: new ObjectId(id) });
  const { _v, ...plain } = doc as Record<string, unknown>;
  assert.ok(_v);
  assert.deepEqual(jobDisputeInputs(doc as never), jobDisputeInputs(plain as never));
});

test("delete keeps a history record of the job", async () => {
  const id = await fresh();
  assert.equal(await trackedDelete(ctx, id, roy, "crm-ui-delete"), true);
  const ev = (await jobHistory(ctx, id)).find((e) => e.type === "deleted")!;
  assert.equal(ev.snapshot?.totalPaidCard, 1000);
});

test("the browser cannot write verification metadata", async () => {
  const id = await fresh();
  await edit(id, { _v: { rev: 99, dailyRev: 99 }, _verify: { status: "weekly_current" } } as never);
  const v = await view(id);
  assert.equal(v.rev, 1);
  assert.equal(v.daily, null);
});

test("undo daily verification: removes it, keeps the history, then can verify again", async () => {
  const { unverifyDaily } = await import("./job-revision-server.ts");
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  const r = await unverifyDaily(ctx, id, roy);
  assert.ok(r.ok);
  const v = await view(id);
  assert.equal(v.status, "not_verified");
  assert.equal(v.daily, null);
  assert.deepEqual((await jobHistory(ctx, id)).map((e) => e.type), ["created", "verify_daily", "unverify_daily"]);
  const again = await unverifyDaily(ctx, id, roy);
  assert.equal(!again.ok && again.code, "stale", "nothing current to undo");
  assert.ok((await verifyDaily(ctx, id, 1, roy)).ok);
  assert.equal((await view(id)).status, "daily_current");
});

test("undo daily does not touch the weekly V", async () => {
  const { unverifyDaily } = await import("./job-revision-server.ts");
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await setWeekly(ctx, { jobId: id, on: true, actor: roy, expectedRev: 1 });
  await unverifyDaily(ctx, id, roy);
  const v = await view(id);
  assert.equal(v.status, "weekly_current");
  assert.equal(v.daily, null);
});

test("correction made: a change after verification flags the row with exactly what changed", async () => {
  const id = await fresh();
  // Changes before any verification are normal work, not corrections.
  await edit(id, { tipsCard: 120 });
  assert.equal((await view(id)).correction, null);
  await verifyDaily(ctx, id, 2, roy);
  await edit(id, { totalPaidCard: 1100, tech: "Kfir" }, { reason: "wrong amount and tech" });
  const c = (await view(id)).correction!;
  assert.equal(c.count, 1);
  assert.equal(c.by, "malik");
  assert.deepEqual(c.changes.map((x) => [x.field, x.from, x.to]), [["totalPaidCard", 1000, 1100], ["tech", "Ofek", "Kfir"]]);
  // Re-verifying keeps the flag (the correction happened); a second one counts.
  await verifyDaily(ctx, id, 3, roy);
  await edit(id, { notes: "fixed" });
  const c2 = (await view(id)).correction!;
  assert.equal(c2.count, 2);
  assert.deepEqual(c2.changes.map((x) => x.field), ["notes"]);
  const ev = (await jobHistory(ctx, id)).filter((e) => e.correction);
  assert.equal(ev.length, 2);
  const filtered = await ctx.db.collection(JOB_COLL).countDocuments({ $and: [{ _id: new ObjectId(id) }, VERIFY_FILTERS.corrected] } as never);
  assert.equal(filtered, 1);
});

test("correction made: undoing a verification does not hide later corrections; auto-link is not one", async () => {
  const { unverifyDaily } = await import("./job-revision-server.ts");
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await unverifyDaily(ctx, id, roy);
  await trackedUpdate(ctx, { jobId: id, set: { invoiceNumber: "IN-9" }, actor: null, source: "scanpay-auto-link" });
  assert.equal((await view(id)).correction, null, "the nightly auto-link is not a correction");
  await edit(id, { tipsCard: 0 });
  assert.equal((await view(id)).correction?.count, 1, "still a verified-once job");
});

test("correction made: an outside change to a verified job shows at once, then is recorded", async () => {
  const id = await fresh();
  await verifyDaily(ctx, id, 1, roy);
  await ctx.db.collection(JOB_COLL).updateOne({ _id: new ObjectId(id) }, { $set: { techParts: 999 } });
  const pending = (await view(id)).correction!;
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.changes.map((x) => [x.field, x.from, x.to]), [["techParts", 200, 999]]);
  await reconcileExternal(ctx, (await ctx.db.collection(JOB_COLL).findOne({ _id: new ObjectId(id) })) as never);
  const done = (await view(id)).correction!;
  assert.equal(done.pending, false);
  assert.equal(done.count, 1);
  assert.equal(done.source, "external");
  assert.equal(done.by, null);
});
