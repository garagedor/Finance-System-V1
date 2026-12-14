// Owner 2026-12-14: Arena prizes are NOT in the Balance Report (page, Quick Totals,
// multi-tech, PDFs, ledger import). Every one of those reads prizes only through
// arenaPrizeEffects / arenaPrizeSection, so this pins all of them to "no prize lines".
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { arenaPrizeEffects, arenaPrizeSection, PRIZES_IN_BALANCE_REPORT } from "./arena-prize-report.ts";

test("prizes are off in the Balance Report: no lines, zero totals, no Arena database read", async () => {
  assert.equal(PRIZES_IN_BALANCE_REPORT, false);
  const e = await arenaPrizeEffects("Adar", "2026-11-23", "2026-11-29"); // would need the Arena DB if it read anything
  assert.deepEqual(e, { tech: { lines: [], total: 0 }, location: { lines: [], total: 0 }, available: true });
  for (const mode of ["tech", "location"] as const)
    assert.deepEqual(await arenaPrizeSection("Adar", null, null, mode), { available: true, lines: [], total: 0 });
});

test("every Balance Report surface gets prizes only through this module", () => {
  for (const f of ["src/app/api/balance-report/route.ts", "src/app/api/balance-report/pdf/route.ts", "src/app/api/portal/ledger/[id]/crm-report/route.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.match(src, /from ['"]@\/lib\/arena-prize-report['"]/, f);
    assert.doesNotMatch(src, /listPrizeCredits|prizeEffects\(/, `${f} must not read prize credits directly`);
  }
});
