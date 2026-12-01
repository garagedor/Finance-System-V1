import { test } from "node:test";
import assert from "node:assert/strict";
import { cloneRules, SEED_BALANCED_PERFORMANCE_P3, validateRules } from "./config";
import { creditDocs, nyDate, planPrizeCredits, prizeEffects, prizeRowLabels, type PlanInput, type PrizeCreditDoc } from "./prize-credits";

const rules = () => cloneRules(SEED_BALANCED_PERFORMANCE_P3);
const base = (over: Partial<PlanInput> = {}): PlanInput => ({
  competitionId: "arena_2026-11-23", weekStart: "2026-11-23", approvedAt: "2026-12-01T15:30:00Z", resultContentHash: "h",
  rules: rules(),
  winners: [
    { competitorId: "u_adar", displayName: "Adar S.", prizeCents: 55000, prizePosition: 1, wonMostImproved: false },
    { competitorId: "u_ben", displayName: "Ben K.", prizeCents: 40000, prizePosition: 2, wonMostImproved: false },
    { competitorId: "u_mi", displayName: "Mia L.", prizeCents: 25000, prizePosition: null, wonMostImproved: true },
    { competitorId: "u_none", displayName: "Nobody", prizeCents: 0, prizePosition: null, wonMostImproved: false },
  ],
  crmNames: { u_adar: ["Adar"], u_ben: ["Ben", "Ben K"], u_mi: ["Mia"] },
  techLocation: { Adar: "Chicago", Ben: "Milwaukee", "Ben K": "Milwaukee", Mia: "Ohio" },
  locationManager: { Chicago: "Or Hemo", Milwaukee: "Dana M", Ohio: "" },
  existing: [],
  ...over,
});

test("plan: 50% default charged to the location manager; every prize incl. Most Improved; dated the competition week's Sunday", () => {
  const p = planPrizeCredits(base({ techChoice: { u_ben: "Ben" }, companyPaysFull: ["u_mi"] }));
  assert.equal(p.creditDate, "2026-11-29");
  assert.equal(p.lmShareBp, 5000);
  const adar = p.lines.find((l) => l.competitorId === "u_adar")!;
  assert.deepEqual([adar.crmTech, adar.location, adar.areaManagerName, adar.amountCents, adar.lmChargeCents, adar.problems.length], ["Adar", "Chicago", "Or Hemo", 55000, 27500, 0]);
  const mia = p.lines.find((l) => l.competitorId === "u_mi")!;
  assert.equal(mia.mostImproved, true);
  assert.equal(mia.lmChargeCents, 0); // no manager, owner confirmed company pays all
  assert.equal(mia.companyPaysFull, true);
  assert.equal(p.lines.length, 3); // $0 standings are not winners
  assert.equal(p.ready.length, 3);
  assert.equal(nyDate("2026-12-01T04:30:00Z"), "2026-11-30"); // 11:30 PM in New York
});

test("plan blocks: several CRM names need a choice; a location without a manager needs the owner's confirmation", () => {
  const p = planPrizeCredits(base());
  const ben = p.lines.find((l) => l.competitorId === "u_ben")!;
  assert.match(ben.problems.join(), /choose which CRM name/);
  const mia = p.lines.find((l) => l.competitorId === "u_mi")!;
  assert.match(mia.problems.join(), /no location manager assigned/);
  assert.deepEqual(p.ready.map((l) => l.competitorId), ["u_adar"]);
  const bad = planPrizeCredits(base({ techChoice: { u_ben: "Someone Else" } }));
  assert.match(bad.lines.find((l) => l.competitorId === "u_ben")!.problems.join(), /not one of this winner's CRM names/);
  const unmapped = planPrizeCredits(base({ crmNames: {} }));
  assert.ok(unmapped.lines.every((l) => /no CRM technician name/.test(l.problems.join())));
});

test("the share is a per-week rule (0–100%), validated", () => {
  const r = rules(); r.prizes.locationManagerShareBp = 2500;
  const p = planPrizeCredits(base({ rules: r, techChoice: { u_ben: "Ben" }, companyPaysFull: ["u_mi"] }));
  assert.equal(p.lines.find((l) => l.competitorId === "u_adar")!.lmChargeCents, 13750);
  const ctx = { knownStatuses: r.qualifying.statuses, ceilingCents: 10_000_000 };
  assert.deepEqual(validateRules(r, ctx), []);
  r.prizes.locationManagerShareBp = 10_001;
  assert.ok(validateRules(r, ctx).some((x) => /location manager's share/.test(x)));
});

test("posting is idempotent; a voided credit can be re-posted under a new id", () => {
  const plan = planPrizeCredits(base({ techChoice: { u_ben: "Ben" }, companyPaysFull: ["u_mi"] }));
  const meta = { competitionId: "arena_2026-11-23", weekStart: "2026-11-23", resultContentHash: "h", postedBy: "owner", postedAt: "2026-12-01T16:00:00Z" };
  const docs = creditDocs(plan, meta, []);
  assert.deepEqual(docs.map((d) => d._id), ["arena_2026-11-23:u_adar", "arena_2026-11-23:u_ben", "arena_2026-11-23:u_mi"]);
  const again = planPrizeCredits(base({ existing: docs, techChoice: { u_ben: "Ben" }, companyPaysFull: ["u_mi"] }));
  assert.equal(again.ready.length, 0); // already posted
  const voided: PrizeCreditDoc[] = docs.map((d) => (d.competitorId === "u_adar" ? { ...d, voided: { by: "owner", at: "t", reason: "wrong tech" } } : d));
  const after = planPrizeCredits(base({ existing: voided, techChoice: { u_ben: "Ben" }, companyPaysFull: ["u_mi"] }));
  assert.deepEqual(after.ready.map((l) => l.competitorId), ["u_adar"]);
  assert.equal(creditDocs(after, meta, voided)[0]._id, "arena_2026-11-23:u_adar:2");
});

test("report effects: tech report −prize (company owes tech); location report +manager share; only that tech, only in range, voided ignored", () => {
  const plan = planPrizeCredits(base({ techChoice: { u_ben: "Ben" }, companyPaysFull: ["u_mi"] }));
  const docs = creditDocs(plan, { competitionId: "arena_2026-11-23", weekStart: "2026-11-23", resultContentHash: "h", postedBy: "o", postedAt: "t" }, []);
  const e = prizeEffects(docs, "Adar", "2026-11-23", "2026-11-29");
  assert.equal(e.tech.total, -550);
  assert.equal(e.location.total, 275);
  assert.match(e.tech.lines[0].label, /1st place · week of 2026-11-23 · company owes Adar S\. \$550\.00/);
  assert.match(e.location.lines[0].label, /Or Hemo pays 50% of Adar S\.'s \$550\.00/);
  assert.deepEqual(prizeEffects(docs, "Adar", "2026-11-30", "2026-12-06").tech.lines, []); // the following week: not there
  assert.deepEqual(prizeEffects(docs, "Ben", "2026-11-29T00:00:00", "2026-11-29T23:59:59").tech.total, -400);
  assert.equal(prizeEffects(docs, "Mia", "2026-11-23", "2026-11-29").location.lines.length, 0); // company paid all
  const v = docs.map((d) => ({ ...d, voided: { by: "o", at: "t", reason: "x" } }));
  assert.deepEqual(prizeEffects(v, "Adar", null, null), { tech: { lines: [], total: 0 }, location: { lines: [], total: 0 } });
  assert.deepEqual(prizeRowLabels(e.tech.lines[0].label), ["🏆 Arena 1st place", "Prize · week 11/23"]);
  assert.deepEqual(prizeRowLabels(e.location.lines[0].label), ["🏆 Arena 1st place", "Manager 50% share"]);
  // No credits at all → zero effect (every existing report number unchanged).
  assert.deepEqual(prizeEffects([], "Adar", null, null), { tech: { lines: [], total: 0 }, location: { lines: [], total: 0 } });
});
