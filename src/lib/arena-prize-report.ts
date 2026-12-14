// CRM side · 317 LIVE ARENA prize lines for the Balance Report, its PDF and the
// ledger "Add CRM Balance Report" import. TURNED OFF 2026-12-14 (PRIZES_IN_BALANCE_REPORT). READ-ONLY: prize credits are posted by the
// owner in the Arena Control Center and stored in the Arena database; this module
// only reads them (through the Arena's own restricted connection).
//
// Sign convention = the Balance Report's: positive = the subject owes the company.
//   Tech mode:     −prize          (the company owes the technician the prize)
//   Location mode: +manager share  (the location manager owes the company their share)
// With no prize credits every effect is 0, so every existing number is unchanged.
import "server-only";
import { arenaContexts } from "@/lib/arena/admin-service";
import { ArenaEnvError } from "@/lib/arena/env";
import { listPrizeCredits, prizeEffects, type PrizeEffects, type PrizeReportLine } from "@/lib/arena/prize-credits";

export type { PrizeReportLine };

export interface ArenaPrizeSection {
  /** false = the Arena database could not be read: prize lines may be missing (shown as a warning). */
  available: boolean;
  lines: PrizeReportLine[];
  /** Σ balanceEffect, dollars. */
  total: number;
}

const NONE: PrizeEffects = { tech: { lines: [], total: 0 }, location: { lines: [], total: 0 } };

/**
 * Owner 2026-12-14: "take out the prizes from the balance report, show it only on the
 * 317 live arena manager". false = no prize lines in the Balance Report, its Quick
 * Totals, the multi-tech view, the PDFs or the ledger "Add CRM Balance Report" import;
 * the prize records stay in the Arena Control Center (Results → Prizes). true restores
 * the 2026-12-01 behaviour unchanged.
 */
export const PRIZES_IN_BALANCE_REPORT = false;

/** Both sides for one CRM technician over [start, end]. */
export async function arenaPrizeEffects(crmTech: string, start: string | null, end: string | null): Promise<PrizeEffects & { available: boolean }> {
  if (!PRIZES_IN_BALANCE_REPORT || !crmTech) return { ...NONE, available: true };
  try {
    const { arenaDb } = await arenaContexts();
    const credits = await listPrizeCredits(arenaDb, { crmTech });
    return { ...prizeEffects(credits, crmTech, start, end), available: true };
  } catch (e) {
    // No Arena in this environment (e.g. a preview without the Arena settings): there are no prizes to show.
    if (e instanceof ArenaEnvError) return { ...NONE, available: true };
    console.error("[arena-prizes] could not read prize credits:", e instanceof Error ? e.message : e);
    return { ...NONE, available: false };
  }
}

/** The section one report mode shows. */
export async function arenaPrizeSection(crmTech: string, start: string | null, end: string | null, mode: "tech" | "location"): Promise<ArenaPrizeSection> {
  const e = await arenaPrizeEffects(crmTech, start, end);
  const side = mode === "location" ? e.location : e.tech;
  return { available: e.available, lines: side.lines, total: side.total };
}
