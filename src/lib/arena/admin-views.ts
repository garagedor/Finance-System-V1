/**
 * Control Center read models (admin only, read-only): the standings a week is
 * currently shown with, a spreadsheet of them, and a week-over-week matrix.
 * Nothing here recomputes or writes: an active week uses its last stored live
 * snapshot (the per-minute refresh keeps it fresh).
 */
import type { LifecycleContext } from "./lifecycle";
import type { CompetitionDoc } from "./config-store";
import { SCORE_SCALE } from "./engine";

export interface ShownRow {
  competitorId: string;
  displayName: string;
  location: string;
  rank: number;
  score: number;
  eligible: boolean;
  prizeEligible: boolean;
  gates: { jobs: boolean; avgTicket: boolean; closingRate: boolean };
  assignedJobs: number;
  closedJobs: number;
  qualifyingJobs: number;
  closingRate: number;
  avgTicket: number;
  closingScore: number | null;
  avgScore: number | null;
  prizePosition: number | null;
  prizeCents: number;
  wonMostImproved: boolean;
  miImprovement: number | null;
}

export interface Shown {
  kind: "approved" | "review" | "provisional" | "live" | "none";
  at: string | null;
  rows: ShownRow[];
}

type Std = {
  competitorId: string; displayName: string; location: string; rank: number; score: number; eligible: boolean; prizeEligible?: boolean;
  gates: { jobs: unknown; avgTicket: unknown; closingRate: unknown }; assignedJobs: number; closedJobs: number; qualifyingJobs: number;
  closingRate: number; avgTicket: number; closingScore?: number; avgScore?: number; closingIndex: number; avgIndex: number;
  prizePosition: number | null; prizeCents: number; wonMostImproved: boolean; mostImproved: { improvement: number } | null;
};
const met = (g: unknown) => (typeof g === "boolean" ? g : !!(g as { met?: boolean } | null)?.met);

export function toShownRow(s: Std): ShownRow {
  return {
    competitorId: s.competitorId, displayName: s.displayName, location: s.location, rank: s.rank, score: s.score,
    eligible: s.eligible, prizeEligible: s.prizeEligible ?? s.eligible,
    gates: { jobs: met(s.gates.jobs), avgTicket: met(s.gates.avgTicket), closingRate: met(s.gates.closingRate) },
    assignedJobs: s.assignedJobs, closedJobs: s.closedJobs, qualifyingJobs: s.qualifyingJobs,
    closingRate: s.closingRate, avgTicket: s.avgTicket,
    closingScore: s.closingScore ?? SCORE_SCALE * s.closingIndex, avgScore: s.avgScore ?? SCORE_SCALE * s.avgIndex,
    prizePosition: s.prizePosition, prizeCents: s.prizeCents, wonMostImproved: s.wonMostImproved,
    miImprovement: s.mostImproved ? s.mostImproved.improvement : null,
  };
}

/** The standings a week is shown with right now, from STORED records only. */
export async function shownStandings(lc: LifecycleContext, c: CompetitionDoc): Promise<Shown> {
  const result = await lc.lc.results.findOne({ _id: c._id });
  if (result) return { kind: "approved", at: result.approvedAt, rows: result.standings.map((s) => toShownRow(s as never)) };
  const review = c.status === "in_review" || c.status === "approved"
    ? await lc.lc.snapshots.findOne({ competitionId: c._id, kind: "reconciled" }, { sort: { n: -1 } })
    : null;
  const snap = review
    ?? (await lc.lc.snapshots.findOne({ _id: `${c._id}:provisional` }))
    ?? (await lc.lc.snapshots.findOne({ _id: `${c._id}:live` }));
  if (!snap) return { kind: "none", at: null, rows: [] };
  const kind = snap.kind === "reconciled" ? "review" : (snap.kind as "provisional" | "live");
  return { kind, at: snap.computedAt, rows: snap.result.results.map((s) => toShownRow(s as never)) };
}

export interface TrendWeek { weekStart: string; status: string; beta: boolean; kind: Shown["kind"] }
export interface TrendCell { rank: number; score: number; eligible: boolean; prizeCents: number; jobs: number }
export interface TrendPerson { competitorId: string; displayName: string; location: string; cells: (TrendCell | null)[]; rankChange: number | null; scoreChange: number | null }

/**
 * Week-over-week matrix. `weeks` newest first; each person has one cell per week
 * (null = not on that week's board). rankChange/scoreChange compare the newest
 * week with the one before it (positive rankChange = moved up).
 */
export function buildTrend(weeks: { week: TrendWeek; rows: ShownRow[] }[]): { weeks: TrendWeek[]; people: TrendPerson[] } {
  const people = new Map<string, TrendPerson>();
  weeks.forEach(({ rows }, i) => {
    for (const r of rows) {
      let p = people.get(r.competitorId);
      if (!p) {
        p = { competitorId: r.competitorId, displayName: r.displayName, location: r.location, cells: weeks.map(() => null), rankChange: null, scoreChange: null };
        people.set(r.competitorId, p);
      }
      p.cells[i] = { rank: r.rank, score: r.score, eligible: r.eligible, prizeCents: r.prizeCents, jobs: r.qualifyingJobs };
    }
  });
  for (const p of people.values()) {
    const [a, b] = p.cells;
    if (a && b) { p.rankChange = b.rank - a.rank; p.scoreChange = Number((a.score - b.score).toFixed(2)); }
  }
  const latestRank = (p: TrendPerson) => p.cells.find((x) => x)?.rank ?? Infinity;
  const firstWeek = (p: TrendPerson) => p.cells.findIndex((x) => x);
  return {
    weeks: weeks.map((w) => w.week),
    people: [...people.values()].sort((x, y) => firstWeek(x) - firstWeek(y) || latestRank(x) - latestRank(y) || x.displayName.localeCompare(y.displayName)),
  };
}
