// Split jobs — one customer payment, two CRM jobs.
//
// The same lead sometimes arrives from two providers. When the technician
// closes it, the office splits the job between them: two Job rows, same
// address (one prefixed "(d)"), same day, same technician, each carrying its
// share of the amount, tip and parts, each under its own provider.
//
// A ScanPay dispute/refund is for the customer's WHOLE payment but links to
// ONE of those rows. Run against one half, the locked formula sees a dispute
// bigger than the job, caps the recovery at that half, charges only that
// half's provider, and the other half's loss silently lands on the company.
//
// Owner rules (2026-12-09):
//   · a split is never assumed — the inbox suggests it, a person confirms it;
//   · the disputed amount is divided between the halves in proportion to what
//     each half collected (job amount + tip — the same "collected" the formula
//     uses), then the locked formula runs on each half with that half's own
//     amounts, parts and provider %.
//
// Pure: no database. The server side is lib/dispute-split-server.

import { jobDisputeInputs } from "./dispute-charge.ts";
import type { JobRow } from "@/types/job";
import type { ScanpayComputedShare } from "@/types/scanpay";
import type { PostingCoverage, TargetCoverage } from "./dispute-targets.ts";

export interface SplitHalf {
  /** CRM Job _id. */
  jobId: string;
  provider: string | null;
  /** Job amount + gross tip at the time the split was confirmed. */
  collected: number;
  /** This half's share of the disputed/refunded amount. */
  amount: number;
  /** The canonical finance_dispute/finance_refund record for this half,
   *  once something has been posted for it. */
  recordId: string | null;
  /** The locked formula run on this half (dry run), for display and for
   *  coverage before anything is posted. Null when it could not be computed. */
  share?: ScanpayComputedShare | null;
  computeError?: string | null;
}

export interface DisputeSplit {
  confirmedAt: string;
  confirmedBy: string;
  /** halves[0] is always the item's matched job. */
  halves: SplitHalf[];
}

/** Address with the office's markers stripped: "(d) ", "(1) ", leading spaces,
 *  case, punctuation and the ", USA" tail. */
export function baseAddress(address: unknown): string {
  return String(address ?? "")
    .replace(/^\s*(\((?:d|\d+)\)\s*)+/i, "")
    .replace(/,?\s*(usa|united states)\s*$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    // The street part is enough and survives "IL" vs "Illinois", zip/no zip.
    .slice(0, 14);
}

/** Collected the way the formula sees it: job amount (excl tip) + gross tip. */
export function collectedOf(job: Partial<JobRow>): number {
  const i = jobDisputeInputs(job);
  return Math.round((i.jobAmount + i.grossTip) * 100) / 100;
}

type SplitJobLike = Partial<JobRow> & { _id?: unknown };

/**
 * Is `other` the other half of a split with `job`?
 * Same day, same technician, same address (markers ignored), and both halves
 * actually collected money. Return visits fall out on the date; leftover
 * duplicates (Pending/Canceled, $0) fall out on the money.
 */
export function isSplitSibling(job: SplitJobLike, other: SplitJobLike): boolean {
  if (String(job._id) === String(other._id)) return false;
  if (!job.date || job.date !== other.date) return false;
  const t1 = String(job.tech ?? "").trim().toLowerCase();
  const t2 = String(other.tech ?? "").trim().toLowerCase();
  if (!t1 || t1 !== t2) return false;
  const a1 = baseAddress(job.address);
  if (a1.length < 6 || a1 !== baseAddress(other.address)) return false;
  return collectedOf(job) > 0 && collectedOf(other) > 0;
}

/**
 * Divide `total` across the halves in proportion to `collected`, in cents, so
 * the parts always add back to the total exactly. The rounding remainder goes
 * to the largest half. All-zero collected (should not happen — siblings must
 * have collected money) falls back to equal parts.
 */
export function divideByCollected(total: number, collected: number[]): number[] {
  const cents = Math.round(total * 100);
  if (collected.length === 0) return [];
  const sum = collected.reduce((s, c) => s + Math.max(0, c), 0);
  const weights = sum > 0 ? collected.map((c) => Math.max(0, c) / sum) : collected.map(() => 1 / collected.length);
  const parts = weights.map((w) => Math.floor(cents * w));
  let rest = cents - parts.reduce((s, p) => s + p, 0);
  // Largest half first takes the leftover cents, deterministically.
  const order = weights.map((w, i) => [w, i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(([, i]) => i);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) parts[order[k]] += 1;
  return parts.map((p) => p / 100);
}

/** Build the halves for a confirmed split. `jobs[0]` must be the matched job. */
export function buildHalves(total: number, jobs: SplitJobLike[]): SplitHalf[] {
  const collected = jobs.map(collectedOf);
  const amounts = divideByCollected(total, collected);
  return jobs.map((j, i) => ({
    jobId: String(j._id),
    provider: (j.provider as string | undefined) ?? null,
    collected: collected[i],
    amount: amounts[i],
    recordId: null,
  }));
}

/** A split that has anything posted under it cannot be undone or re-split. */
export function splitHasPostings(split: DisputeSplit | null | undefined): boolean {
  return !!split?.halves.some((h) => !!h.recordId);
}

/* ── Coverage across halves ──────────────────────────────────────────────
   Each half is its own canonical record with its own coverage. The inbox
   shows ONE row per dispute, so the halves are merged per target:
     · posted      only when EVERY half is posted;
     · available   when at least one half still needs it and every other half
                   is either posted or available — posting then finishes the
                   halves that are missing (a half that already has it is
                   skipped, never charged twice);
     · review      when any half is under review;
     · amounts     summed. Reasons carry the half they came from.            */


export function mergeSplitCoverage(perHalf: PostingCoverage[], labels: string[]): PostingCoverage {
  if (perHalf.length === 1) return perHalf[0];
  const label = (i: number) => labels[i] ?? `half ${i + 1}`;
  const targets: TargetCoverage[] = perHalf[0].targets.map((first, ti) => {
    const rows = perHalf.map((c) => c.targets[ti]);
    const allPosted = rows.every((r) => r.posted);
    const anyReview = rows.some((r) => r.state === "REVIEW_REQUIRED");
    const someOpen = rows.some((r) => r.available);
    const blocked = rows.findIndex((r) => !r.posted && !r.available);
    const available = !allPosted && !anyReview && someOpen && blocked === -1;
    const reasonAt = rows.findIndex((r) => !!r.reason && !r.posted);
    const postedRows = rows.filter((r) => r.posted);
    const ledgers = [...new Set(postedRows.map((r) => r.ledgerName).filter(Boolean))];
    return {
      ...first,
      amount: Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100,
      eligible: rows.every((r) => r.eligible || r.posted),
      reason: reasonAt >= 0 ? `${label(reasonAt)}: ${rows[reasonAt].reason}` : null,
      posted: allPosted,
      ledgerId: postedRows[0]?.ledgerId ?? null,
      ledgerEntryId: postedRows[0]?.ledgerEntryId ?? null,
      ledgerName: ledgers.length ? ledgers.join(" + ") : null,
      postedAt: postedRows[0]?.postedAt ?? null,
      postedAmount: postedRows.length ? Math.round(postedRows.reduce((s, r) => s + (r.postedAmount ?? 0), 0) * 100) / 100 : null,
      reversed: !allPosted && rows.some((r) => r.reversed),
      chargedElsewhere: rows.find((r) => r.chargedElsewhere)?.chargedElsewhere ?? null,
      state: allPosted ? "POSTED" : anyReview ? "REVIEW_REQUIRED" : "UNPOSTED",
      reviewReason: anyReview ? rows.map((r, i) => (r.reviewReason ? `${label(i)}: ${r.reviewReason}` : null)).filter(Boolean).join(" ") : null,
      available,
    };
  });
  return {
    targets,
    anyPosted: perHalf.some((c) => c.anyPosted),
    remaining: targets.filter((t) => t.available).map((t) => t.target),
    postedTotal: Math.round(perHalf.reduce((s, c) => s + c.postedTotal, 0) * 100) / 100,
    reviewRequired: targets.some((t) => t.state === "REVIEW_REQUIRED"),
    evidence: perHalf.flatMap((c) => c.evidence),
  };
}

/** Add the halves' shares into one, for the inbox "Shares" line. */
export function sumShares(shares: (ScanpayComputedShare | null | undefined)[]): ScanpayComputedShare | null {
  const ok = shares.filter((s): s is ScanpayComputedShare => !!s);
  if (!ok.length) return null;
  const add = (k: keyof ScanpayComputedShare) => Math.round(ok.reduce((t, s) => t + (Number(s[k]) || 0), 0) * 100) / 100;
  return {
    providerCharge: add("providerCharge"),
    technicianPortion: add("technicianPortion"),
    areaManagerOwnPortion: add("areaManagerOwnPortion"),
    companyCharge: add("companyCharge"),
    amLedgerCharge: add("amLedgerCharge"),
    partsLoss: add("partsLoss"),
    jobCollected: add("jobCollected"),
    jobAmount: add("jobAmount"),
    grossTip: add("grossTip"),
  };
}

/**
 * The halves for a (possibly changed) total. Refund amounts arrive late or get
 * corrected (payout lines, a person at confirm time), so a split confirmed
 * against one amount may be posted against another. Unchanged → as is.
 * Changed with nothing posted → re-divided by the stored collected amounts.
 * Changed after a half was posted → null: the caller must refuse, because
 * the posted half was charged on the old figure.
 */
export function halvesForTotal(split: DisputeSplit, total: number): SplitHalf[] | null {
  const sum = Math.round(split.halves.reduce((s, h) => s + h.amount, 0) * 100);
  if (sum === Math.round(total * 100)) return split.halves;
  if (splitHasPostings(split)) return null;
  const amounts = divideByCollected(total, split.halves.map((h) => h.collected));
  return split.halves.map((h, i) => ({ ...h, amount: amounts[i], share: null, computeError: null }));
}
