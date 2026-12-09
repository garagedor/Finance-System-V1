import { test } from "node:test";
import assert from "node:assert/strict";
import { baseAddress, isSplitSibling, divideByCollected, buildHalves, collectedOf } from "./dispute-split.ts";

// Real shapes from production (2026-12-09).
const rockfordA = { _id: "a", date: "2026-11-04", tech: "Ofek", provider: "Eyal", address: "(d) 734 Parkview Ave, Rockford, IL 61107", totalPaidCard: "937", tipsCard: "93.5", techParts: "125" };
const rockfordB = { _id: "b", date: "2026-11-04", tech: "Ofek", provider: "AS", address: "734 Parkview Ave Rockford, IL 61107, USA", totalPaidCard: "937", tipsCard: "93.5", techParts: "125" };

test("baseAddress strips (d)/(1) markers, punctuation and USA", () => {
  assert.equal(baseAddress(rockfordA.address), baseAddress(rockfordB.address));
  assert.equal(baseAddress("(1) 2212 Prairie Avenue"), baseAddress("2212 Prairie Avenue"));
  assert.equal(baseAddress("  (d) 7159 Walnut Grove Way North"), baseAddress("7159 Walnut Grove Way North, Maple Grove"));
});

test("split siblings: same day, tech, address, both collected", () => {
  assert.equal(isSplitSibling(rockfordA, rockfordB), true);
  assert.equal(isSplitSibling(rockfordA, rockfordA), false, "not its own sibling");
});

test("return visit on another day is not a split", () => {
  assert.equal(isSplitSibling(rockfordA, { ...rockfordB, date: "2026-11-07" }), false);
});

test("leftover $0 duplicate is not a split", () => {
  assert.equal(isSplitSibling(rockfordA, { ...rockfordB, totalPaidCard: 0, tipsCard: 0 }), false);
});

test("different technician is not a split", () => {
  assert.equal(isSplitSibling(rockfordA, { ...rockfordB, tech: "Kfir" }), false);
});

test("divideByCollected is proportional and sums exactly", () => {
  assert.deepEqual(divideByCollected(2062.17, [1030.5, 1030.5]), [1031.09, 1031.08]);
  assert.deepEqual(divideByCollected(100, [300, 100]), [75, 25]);
  const parts = divideByCollected(1000, [1, 1, 1]);
  assert.equal(Math.round(parts.reduce((s, p) => s + p, 0) * 100), 100000);
  assert.deepEqual(divideByCollected(10, [0, 0]), [5, 5]);
});

test("buildHalves: matched job first, amounts by collected", () => {
  const h = buildHalves(2062.17, [rockfordA, rockfordB]);
  assert.equal(collectedOf(rockfordA), 1030.5);
  assert.deepEqual(h.map((x) => [x.jobId, x.provider, x.amount, x.recordId]), [["a", "Eyal", 1031.09, null], ["b", "AS", 1031.08, null]]);
});

import { resolveCoverage } from "./dispute-targets.ts";
import { mergeSplitCoverage, sumShares } from "./dispute-split.ts";

const ctx = { hasProvider: true, hasAreaManager: true, hasTechnician: true };
const snap = (am: number, prov: number) => ({ technicianPortion: am * 0.8, areaManagerOwnPortion: am * 0.2, providerCharge: prov, amLedgerCharge: am });
const entry = (id: string, party: "combined" | "provider", amount: number) => ({ _id: id, ledger_id: "L" + id, posted_party: party, amount, date: "2026-12-09", created_at: "2026-12-09", ledger_name: "Ledger " + id });

test("merged coverage: nothing posted → combined available, amounts summed", () => {
  const a = resolveCoverage({ snapshot: snap(100, 50), entries: [], context: ctx });
  const b = resolveCoverage({ snapshot: snap(120, 60), entries: [], context: ctx });
  const m = mergeSplitCoverage([a, b], ["Eyal half", "AS half"]);
  const comb = m.targets.find((t) => t.target === "combined")!;
  assert.equal(comb.amount, 220);
  assert.equal(comb.available, true);
  assert.equal(m.anyPosted, false);
});

test("merged coverage: one half posted → still available to finish the other", () => {
  const a = resolveCoverage({ snapshot: snap(100, 50), entries: [entry("1", "combined", 100)], context: ctx });
  const b = resolveCoverage({ snapshot: snap(120, 60), entries: [], context: ctx });
  const m = mergeSplitCoverage([a, b], ["Eyal half", "AS half"]);
  const comb = m.targets.find((t) => t.target === "combined")!;
  assert.equal(comb.posted, false);
  assert.equal(comb.available, true);
  assert.equal(m.anyPosted, true);
  assert.equal(m.postedTotal, 100);
});

test("merged coverage: both halves posted → posted, ledgers listed", () => {
  const a = resolveCoverage({ snapshot: snap(100, 50), entries: [entry("1", "provider", 50)], context: ctx });
  const b = resolveCoverage({ snapshot: snap(120, 60), entries: [entry("2", "provider", 60)], context: ctx });
  const m = mergeSplitCoverage([a, b], ["Eyal half", "AS half"]);
  const prov = m.targets.find((t) => t.target === "provider")!;
  assert.equal(prov.posted, true);
  assert.equal(prov.available, false);
  assert.equal(prov.postedAmount, 110);
  assert.equal(prov.ledgerName, "Ledger 1 + Ledger 2");
});

test("merged coverage: a half that cannot take the target blocks it, with the half named", () => {
  const a = resolveCoverage({ snapshot: snap(100, 50), entries: [], context: ctx });
  const b = resolveCoverage({ snapshot: snap(120, 0), entries: [], context: ctx });
  const m = mergeSplitCoverage([a, b], ["Eyal half", "AS half"]);
  const prov = m.targets.find((t) => t.target === "provider")!;
  assert.equal(prov.available, false);
  assert.match(prov.reason ?? "", /^AS half: /);
});

test("sumShares adds the halves", () => {
  const s = sumShares([{ providerCharge: 1, technicianPortion: 2, areaManagerOwnPortion: 3, companyCharge: 4, amLedgerCharge: 5, partsLoss: 0 }, null, { providerCharge: 1.005, technicianPortion: 0, areaManagerOwnPortion: 0, companyCharge: 0, amLedgerCharge: 0.1, partsLoss: 0 }])!;
  assert.equal(s.amLedgerCharge, 5.1);
  assert.equal(sumShares([null]), null);
});

import { halvesForTotal } from "./dispute-split.ts";

test("halvesForTotal: unchanged / re-divided / refused once posted", () => {
  const split = { confirmedAt: "", confirmedBy: "", halves: buildHalves(100, [rockfordA, rockfordB]) };
  assert.equal(halvesForTotal(split, 100), split.halves);
  assert.deepEqual(halvesForTotal(split, 250)!.map((h) => h.amount), [125, 125]);
  const posted = { ...split, halves: split.halves.map((h, i) => ({ ...h, recordId: i === 0 ? "ref_1" : null })) };
  assert.equal(halvesForTotal(posted, 250), null);
  assert.equal(halvesForTotal(posted, 100), posted.halves);
});
