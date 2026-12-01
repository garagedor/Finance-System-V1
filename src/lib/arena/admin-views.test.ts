import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTrend, toShownRow, type ShownRow } from "./admin-views";

const r = (id: string, rank: number, score: number, extra: Partial<ShownRow> = {}): ShownRow => ({
  competitorId: id, displayName: id.toUpperCase(), location: "L", rank, score, eligible: true, prizeEligible: true,
  gates: { jobs: true, avgTicket: true, closingRate: true }, assignedJobs: 20, closedJobs: 10, qualifyingJobs: 20,
  closingRate: 0.5, avgTicket: 500, closingScore: 100, avgScore: 100, prizePosition: null, prizeCents: 0, wonMostImproved: false, miImprovement: null, ...extra,
});
const w = (weekStart: string) => ({ weekStart, status: "provisional", beta: false, kind: "provisional" as const });

test("trend: one row per person, newest week first, rank change = places moved up", () => {
  const t = buildTrend([
    { week: w("2026-11-23"), rows: [r("a", 1, 120), r("b", 2, 110), r("new", 3, 90)] },
    { week: w("2026-11-16"), rows: [r("b", 1, 130), r("a", 4, 80), r("gone", 2, 100)] },
  ]);
  assert.deepEqual(t.weeks.map((x) => x.weekStart), ["2026-11-23", "2026-11-16"]);
  const by = Object.fromEntries(t.people.map((p) => [p.competitorId, p]));
  assert.equal(by.a.rankChange, 3); // #4 → #1
  assert.equal(by.a.scoreChange, 40);
  assert.equal(by.b.rankChange, -1);
  assert.equal(by.new.rankChange, null);
  assert.equal(by.gone.cells[0], null);
  assert.deepEqual(t.people.map((p) => p.competitorId), ["a", "b", "new", "gone"]); // newest board order, then older-only people
});

test("toShownRow accepts gate objects (snapshots) and booleans (approved records)", () => {
  const base = { competitorId: "x", displayName: "X", location: "L", rank: 1, score: 1, eligible: false, assignedJobs: 1, closedJobs: 0, qualifyingJobs: 1, closingRate: 0, avgTicket: 0, closingIndex: 0.5, avgIndex: 0.25, prizePosition: null, prizeCents: 0, wonMostImproved: false, mostImproved: { improvement: 12.5 } };
  const a = toShownRow({ ...base, gates: { jobs: { met: true }, avgTicket: { met: false }, closingRate: { met: true } } });
  const b = toShownRow({ ...base, gates: { jobs: true, avgTicket: false, closingRate: true } });
  assert.deepEqual(a.gates, { jobs: true, avgTicket: false, closingRate: true });
  assert.deepEqual(b.gates, a.gates);
  assert.equal(a.closingScore, 50);
  assert.equal(a.miImprovement, 12.5);
  assert.equal(a.prizeEligible, false);
});

test("payments: every non-zero payment field, CRM labels, numbers or numeric strings", async () => {
  const { paymentsOf } = await import("./job-source");
  assert.deepEqual(paymentsOf({ totalPaidCard: 450, techPaidCash: "100", lmCheck: 0, totalPaidFinance: "", totalPaidCompanyCash: "$1,200.50", clientName: "X" }), [
    { method: "Tech Cash", amount: 100 }, { method: "Card", amount: 450 }, { method: "Company Cash", amount: 1200.5 },
  ]);
  assert.deepEqual(paymentsOf({}), []);
});

test("location exclusion: everyone whose location (first CRM name with one) is excluded; case-insensitive; nothing when none", async () => {
  const { competitorsInLocations } = await import("./participation");
  const mappings = [
    { supabaseUserId: "u1", crmTechNames: ["Adar"] },
    { supabaseUserId: "u2", crmTechNames: ["Zed", "Bea"] }, // sorted: Bea (Chicago) first
    { supabaseUserId: "u3", crmTechNames: ["Cy"] },
    { supabaseUserId: "", crmTechNames: ["Ghost"] },
  ];
  const techs = [{ _id: "Adar", location: "Chicago" }, { _id: "Bea", location: "chicago" }, { _id: "Zed", location: "Ohio" }, { _id: "Cy", location: "Ohio" }, { _id: "Ghost", location: "Chicago" }];
  assert.deepEqual(competitorsInLocations(mappings, techs, ["Chicago"]), ["u1", "u2"]);
  assert.deepEqual(competitorsInLocations(mappings, techs, ["Ohio"]), ["u3"]);
  assert.deepEqual(competitorsInLocations(mappings, techs, []), []);
});
