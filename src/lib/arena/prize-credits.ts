/**
 * 317 LIVE ARENA · prize credits for the CRM Balance Report (owner decisions 2026-11-30).
 *
 * After the owner APPROVES an official week, the owner may post its prizes to the
 * Balance Reports. Each winner gets one credit:
 *   - Tech mode report of the winner's CRM technician: the company owes the
 *     technician the full prize (balance effect −prize; positive balance = tech owes).
 *   - Location mode report of the same technician (the location manager's side):
 *     the location manager owes the company their share (balance effect +share),
 *     share = the week's rules `prizes.locationManagerShareBp` (default: config.ts).
 * The credit is dated the LAST DAY (Sunday) of the competition week (owner decision
 * 2026-12-01), so it lands in that week's report as a line of its own.
 *
 * Credits live in the ARENA database (`arena_prize_credit`), written only here by the
 * Arena's own user; CRM report code READS them. Nothing here writes CRM collections.
 * Insert-only per (week, winner); a mistake is VOIDED with a reason, never deleted.
 */
import type { Db } from "mongodb";
import type { ArenaRules } from "./types";
import { locationManagerShareBpOf } from "./config";
import { addDays } from "./week";
export { prizeRowLabels } from "./prize-labels";

export const PRIZE_CREDIT_COLLECTION = "arena_prize_credit";
/** Unit conversions only (not business rules). */
const BP = 10_000;
const CENTS_PER_DOLLAR = 100;
const BP_PER_PERCENT = 100;
const toDollars = (cents: number) => cents / CENTS_PER_DOLLAR;

export interface PrizeCreditDoc {
  _id: string; // `${competitionId}:${competitorId}`, then `:2`, `:3`… for a re-post after a void
  competitionId: string;
  weekStart: string;
  /** The approved record the prize comes from (immutable). */
  resultContentHash: string;
  competitorId: string;
  displayName: string;
  /** The CRM technician (Technician._id) whose reports carry the credit. */
  crmTech: string;
  location: string;
  /** Location manager charged (Location.areaManagerName at posting); null = company pays all. */
  areaManagerName: string | null;
  place: number | null;
  mostImproved: boolean;
  amountCents: number;
  lmShareBp: number;
  lmChargeCents: number;
  /** YYYY-MM-DD the credit is dated: the competition week's Sunday. */
  creditDate: string;
  postedBy: string;
  postedAt: string;
  voided: { by: string; at: string; reason: string } | null;
}

/** One winner of an approved week (from the approved record's standings). */
export interface Winner {
  competitorId: string;
  displayName: string;
  prizeCents: number;
  prizePosition: number | null;
  wonMostImproved: boolean;
}

export interface PlanInput {
  competitionId: string;
  weekStart: string;
  approvedAt: string;
  resultContentHash: string;
  rules: ArenaRules;
  winners: Winner[];
  /** TechNameMapping: competitor (Weekly Balance user id) → CRM technician names. */
  crmNames: Record<string, string[]>;
  /** CRM Technician._id → its location. */
  techLocation: Record<string, string>;
  /** CRM Location._id → area manager name (absent/empty = none assigned). */
  locationManager: Record<string, string | null | undefined>;
  existing: PrizeCreditDoc[];
  /** Owner choices: which CRM name to use for a competitor with several. */
  techChoice?: Record<string, string>;
  /** Owner confirmed the company pays the whole prize for these competitors (location without a manager). */
  companyPaysFull?: string[];
}

export interface PlanLine {
  competitorId: string;
  displayName: string;
  place: number | null;
  mostImproved: boolean;
  amountCents: number;
  crmTechOptions: string[];
  crmTech: string | null;
  location: string | null;
  areaManagerName: string | null;
  lmShareBp: number;
  lmChargeCents: number;
  companyPaysFull: boolean;
  /** Already posted (and not voided): nothing to do. */
  posted: PrizeCreditDoc | null;
  /** What still needs the owner (empty = ready to post). */
  problems: string[];
}

/** America/New_York calendar date of an instant. */
export function nyDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

const dollars = (c: number) => `$${toDollars(c).toFixed(2)}`;

/** Pure: what posting would do, and what blocks it. */
export function planPrizeCredits(i: PlanInput): { creditDate: string; lmShareBp: number; lines: PlanLine[]; ready: PlanLine[] } {
  const lmShareBp = locationManagerShareBpOf(i.rules);
  const creditDate = addDays(i.weekStart, 6); // the competition week's Sunday
  const lines: PlanLine[] = [];
  for (const w of i.winners.filter((x) => x.prizeCents > 0)) {
    const posted = i.existing.find((d) => d.competitorId === w.competitorId && d.competitionId === i.competitionId && !d.voided) ?? null;
    const problems: string[] = [];
    const names = [...new Set((i.crmNames[w.competitorId] ?? []).map((n) => n.trim()).filter(Boolean))];
    const chosen = i.techChoice?.[w.competitorId];
    let crmTech: string | null = null;
    if (names.length === 0) problems.push("no CRM technician name is mapped to this winner");
    else if (chosen !== undefined) {
      if (names.includes(chosen)) crmTech = chosen;
      else problems.push(`"${chosen}" is not one of this winner's CRM names (${names.join(", ")})`);
    } else if (names.length === 1) crmTech = names[0];
    else problems.push(`choose which CRM name gets the prize: ${names.join(", ")}`);
    const location = crmTech ? (i.techLocation[crmTech] ?? "").trim() || null : null;
    if (crmTech && !location) problems.push(`CRM technician "${crmTech}" has no location`);
    const manager = location ? (i.locationManager[location] ?? "").trim() || null : null;
    const companyPaysFull = !!i.companyPaysFull?.includes(w.competitorId);
    if (location && !manager && !companyPaysFull)
      problems.push(`location "${location}" has no location manager assigned: assign one on the Area Managers page, or confirm the company pays the whole prize`);
    const charged = manager && lmShareBp > 0;
    lines.push({
      competitorId: w.competitorId, displayName: w.displayName, place: w.prizePosition, mostImproved: w.wonMostImproved,
      amountCents: w.prizeCents, crmTechOptions: names, crmTech, location, areaManagerName: manager,
      lmShareBp: charged ? lmShareBp : 0,
      lmChargeCents: charged ? Math.round((w.prizeCents * lmShareBp) / BP) : 0,
      companyPaysFull: !manager && companyPaysFull,
      posted, problems: posted ? [] : problems,
    });
  }
  return { creditDate, lmShareBp, lines, ready: lines.filter((l) => !l.posted && l.problems.length === 0) };
}

export function prizeLabel(d: Pick<PrizeCreditDoc, "place" | "mostImproved" | "weekStart">): string {
  const what = d.mostImproved ? "Most Improved" : d.place === 1 ? "1st place" : d.place === 2 ? "2nd place" : d.place === 3 ? "3rd place" : `place ${d.place}`;
  return `317 LIVE ARENA prize · ${what} · week of ${d.weekStart}`;
}

export function creditDocs(
  plan: ReturnType<typeof planPrizeCredits>,
  base: { competitionId: string; weekStart: string; resultContentHash: string; postedBy: string; postedAt: string },
  existing: PrizeCreditDoc[],
): PrizeCreditDoc[] {
  return plan.ready.map((l) => {
    const prior = existing.filter((d) => d.competitionId === base.competitionId && d.competitorId === l.competitorId).length;
    return {
    _id: prior === 0 ? `${base.competitionId}:${l.competitorId}` : `${base.competitionId}:${l.competitorId}:${prior + 1}`,
    competitionId: base.competitionId,
    weekStart: base.weekStart,
    resultContentHash: base.resultContentHash,
    competitorId: l.competitorId,
    displayName: l.displayName,
    crmTech: l.crmTech!,
    location: l.location!,
    areaManagerName: l.areaManagerName,
    place: l.place,
    mostImproved: l.mostImproved,
    amountCents: l.amountCents,
    lmShareBp: l.lmShareBp,
    lmChargeCents: l.lmChargeCents,
    creditDate: plan.creditDate,
    postedBy: base.postedBy,
    postedAt: base.postedAt,
    voided: null,
    };
  });
}

// ── effects on the CRM reports (pure) ──────────────────────────────────────

export interface PrizeReportLine {
  creditId: string;
  date: string;
  label: string;
  /** Balance effect in DOLLARS, report sign convention (positive = owes the company). */
  balanceEffect: number;
}

export interface PrizeEffects {
  tech: { lines: PrizeReportLine[]; total: number };
  location: { lines: PrizeReportLine[]; total: number };
}

/** The credits of one CRM technician in [start, end] (inclusive dates), as report lines. */
const ymd = (s: string) => /^\d{4}-\d{2}-\d{2}/.exec(s)?.[0] ?? s;
export function prizeEffects(credits: PrizeCreditDoc[], crmTech: string, start: string | null, end: string | null): PrizeEffects {
  const inRange = credits.filter((c) => !c.voided && c.crmTech === crmTech && (!start || c.creditDate >= ymd(start)) && (!end || c.creditDate <= ymd(end)));
  const tech = inRange.map((c) => ({
    creditId: c._id, date: c.creditDate, label: `${prizeLabel(c)} · company owes ${c.displayName} ${dollars(c.amountCents)}`, balanceEffect: -toDollars(c.amountCents),
  }));
  const location = inRange.filter((c) => c.lmChargeCents > 0).map((c) => ({
    creditId: c._id, date: c.creditDate,
    label: `${prizeLabel(c)} · ${c.areaManagerName ?? "location manager"} pays ${c.lmShareBp / BP_PER_PERCENT}% of ${c.displayName}'s ${dollars(c.amountCents)}`,
    balanceEffect: toDollars(c.lmChargeCents),
  }));
  const sum = (l: PrizeReportLine[]) => Number(l.reduce((s, x) => s + x.balanceEffect, 0).toFixed(2));
  return { tech: { lines: tech, total: sum(tech) }, location: { lines: location, total: sum(location) } };
}

// ── store (Arena database only) ────────────────────────────────────────────

export async function listPrizeCredits(arenaDb: Db, filter: Partial<Pick<PrizeCreditDoc, "competitionId" | "crmTech">> = {}): Promise<PrizeCreditDoc[]> {
  return arenaDb.collection<PrizeCreditDoc>(PRIZE_CREDIT_COLLECTION).find(filter).sort({ creditDate: 1, _id: 1 }).toArray();
}

/** Insert-only: a credit that already exists (posted or voided) is never overwritten. */
export async function insertPrizeCredits(arenaDb: Db, docs: PrizeCreditDoc[]): Promise<{ inserted: string[]; skipped: string[] }> {
  const inserted: string[] = [], skipped: string[] = [];
  const coll = arenaDb.collection<PrizeCreditDoc>(PRIZE_CREDIT_COLLECTION);
  for (const d of docs) {
    try { await coll.insertOne(d); inserted.push(d._id); }
    catch (e) { if ((e as { code?: number }).code === 11000) skipped.push(d._id); else throw e; }
  }
  return { inserted, skipped };
}

export async function voidPrizeCredit(arenaDb: Db, id: string, by: string, reason: string, at: string): Promise<PrizeCreditDoc | null> {
  const coll = arenaDb.collection<PrizeCreditDoc>(PRIZE_CREDIT_COLLECTION);
  const r = await coll.findOneAndUpdate({ _id: id, voided: null }, { $set: { voided: { by, at, reason } } }, { returnDocument: "after" });
  return r ?? null;
}
