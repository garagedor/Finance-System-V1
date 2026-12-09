import "server-only";
import type { UpdateFilter } from "mongodb";
import { coll, FINANCE_COLLECTIONS } from "@/lib/finance-db";
import { postDisputeCharge } from "@/lib/dispute-service";
import { coverageForInboxItem, type RecordCoverage } from "@/lib/dispute-coverage";
import { canPost, TARGET_LABEL, type PostingTarget } from "@/lib/dispute-targets.ts";
import { mergeSplitCoverage, type DisputeSplit, type SplitHalf } from "@/lib/dispute-split";
import { shareFromSnapshot } from "@/lib/scanpay/share";
import type { LedgerRecord } from "@/types/finance-ledger";
import type { DisputeRecord } from "@/types/finance";
import type { DisputeKind } from "@/lib/dispute-charge";

// Posting a ScanPay dispute OR refund that sits on a SPLIT job
// (lib/dispute-split). `kind` picks dispute vs refund; everything else is
// identical.
//
// Each half is posted as its own canonical record — its job, its share of the
// amount — through the same postDisputeCharge every other path uses, so the
// locked formula, the dedup key (record, target), the sibling checks and the
// ledger entry shape are all unchanged. This file only loops over the halves
// and refuses up front if ANY half would refuse, so a post never stops
// halfway on a predictable error.

const ALL_PRESENT = { hasProvider: true, hasAreaManager: true, hasTechnician: true };

export const halfLabel = (h: SplitHalf, i: number) => `half ${i + 1}${h.provider ? ` (${h.provider})` : ""}`;

/** Run the formula on every half (dry run, nothing written). */
export async function previewHalves(halves: SplitHalf[], actor: string, kind: DisputeKind = "dispute"): Promise<SplitHalf[]> {
  const out: SplitHalf[] = [];
  for (const h of halves) {
    const dry = await postDisputeCharge({
      recordId: h.recordId ?? undefined, type: kind, jobId: h.jobId, amount: h.amount, actor, dryRun: true,
    });
    out.push({ ...h, share: dry.ok ? shareFromSnapshot(dry.snapshot) : null, computeError: dry.ok ? null : dry.error });
  }
  return out;
}

/** One merged coverage for the inbox row. */
export async function splitCoverage(split: DisputeSplit, chargedAt: string | null, kind: DisputeKind = "dispute"): Promise<RecordCoverage> {
  const per = await Promise.all(split.halves.map((h) => coverageForInboxItem({
    postedRecordId: h.recordId,
    kind,
    computedShare: h.share ?? null,
    jobId: h.jobId,
    amount: h.amount,
    chargedAt,
    context: ALL_PRESENT,
  })));
  return {
    recordId: split.halves[0].recordId,
    kind,
    ...mergeSplitCoverage(per, split.halves.map(halfLabel)),
  };
}

/** The provider's own ledger, found by name. Never created. */
export async function findProviderLedgerId(provider: string | null): Promise<string | null> {
  const name = (provider ?? "").trim();
  if (!name) return null;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = await coll<LedgerRecord>(FINANCE_COLLECTIONS.ledger).find({
    status: "active",
    role: { $regex: "^provider$", $options: "i" },
    holder_name: { $regex: `^\\s*${esc}\\s*$`, $options: "i" },
  }).limit(2).toArray();
  return found.length === 1 ? found[0]._id : null;
}

export type SplitPostResult =
  /** `halves` is set when some halves were written before the failure, so the
   *  caller can save their record ids. */
  | { ok: false; status: number; error: string; halves?: SplitHalf[] }
  | { ok: true; halves: SplitHalf[]; posted: { half: string; recordId: string; ledgerId: string; amount: number }[]; skipped: string[] };

/**
 * Post one target for every half that still needs it.
 * `ledgerId` applies to all halves; for the provider target each half goes to
 * its own provider's ledger — `ledgerIds[jobId]` if given, else the ledger
 * named after that half's provider.
 */
export async function postSplitTarget(args: {
  kind?: DisputeKind;
  split: DisputeSplit;
  party: PostingTarget | undefined;
  ledgerId?: string;
  ledgerIds?: Record<string, string>;
  techId?: string;
  chargedAt: string | null;
  actor: string;
  date: string;
  /** Dispute: won/lost/open. Refund: "paid". */
  status: "won" | "lost" | "open" | "paid";
  resolvedDate: string | null;
  customerName?: string;
  address?: string;
  notesPrefix: string;
}): Promise<SplitPostResult> {
  const kind: DisputeKind = args.kind ?? "dispute";
  const target: PostingTarget = args.party ?? "combined";
  const halves = args.split.halves.map((h) => ({ ...h }));

  // 1) Which ledger each half posts to.
  const ledgerFor: (string | undefined)[] = [];
  for (let i = 0; i < halves.length; i++) {
    const h = halves[i];
    if (target === "provider") {
      const chosen = args.ledgerIds?.[h.jobId] || (await findProviderLedgerId(h.provider));
      if (!chosen) {
        return { ok: false, status: 400, error: `Choose the provider ledger for ${halfLabel(h, i)} — no single active ledger is named "${h.provider ?? ""}".` };
      }
      ledgerFor.push(chosen);
    } else {
      ledgerFor.push(args.ledgerId);
    }
  }

  // 2) Dry-run every half and check its coverage before writing anything.
  const plan: number[] = [];
  const skipped: string[] = [];
  for (let i = 0; i < halves.length; i++) {
    const h = halves[i];
    const dry = await postDisputeCharge({
      recordId: h.recordId ?? undefined, type: kind, jobId: h.jobId, amount: h.amount,
      ledgerId: ledgerFor[i], party: args.party, techId: args.techId, actor: args.actor, dryRun: true,
    });
    if (!dry.ok) return { ok: false, status: 400, error: `${halfLabel(h, i)}: ${dry.error}` };
    const cov = await coverageForInboxItem({
      postedRecordId: h.recordId, kind, computedShare: shareFromSnapshot(dry.snapshot),
      jobId: h.jobId, amount: h.amount, chargedAt: args.chargedAt, context: ALL_PRESENT,
    });
    const verdict = canPost(cov, target);
    if (verdict.ok) { plan.push(i); continue; }
    if (verdict.code === "already_posted") { skipped.push(halfLabel(h, i)); continue; }
    return { ok: false, status: 409, error: `${halfLabel(h, i)}: ${verdict.error}` };
  }
  if (!plan.length) {
    return { ok: false, status: 409, error: `${TARGET_LABEL[target]} is already posted on every half of this split job.` };
  }

  // 3) Write, half by half. Each write is idempotent per (record, target), so
  //    if one fails the post can simply be run again and finishes the rest.
  const posted: { half: string; recordId: string; ledgerId: string; amount: number }[] = [];
  const dc = coll<DisputeRecord>(FINANCE_COLLECTIONS.dispute);
  for (const i of plan) {
    const h = halves[i];
    const result = await postDisputeCharge({
      recordId: h.recordId ?? undefined,
      type: kind,
      jobId: h.jobId,
      amount: h.amount,
      date: args.date,
      status: args.status,
      customer_name: args.customerName,
      address: args.address,
      notes: `${args.notesPrefix} · split job ${halfLabel(h, i)} of ${halves.length}`,
      ledgerId: ledgerFor[i],
      party: args.party,
      techId: args.techId,
      actor: args.actor,
    });
    if (!result.ok) {
      const done = posted.map((p) => p.half).join(", ");
      return { ok: false, status: 400, error: `${halfLabel(h, i)}: ${result.error}${done ? ` (already posted: ${done} — post again to finish)` : ""}`, halves: posted.length ? halves : undefined };
    }
    h.recordId = result.recordId;
    h.share = shareFromSnapshot(result.snapshot);
    h.computeError = null;
    posted.push({ half: halfLabel(h, i), recordId: result.recordId, ledgerId: result.ledgerId, amount: result.postedAmount });

    if (kind === "dispute" && (args.status === "won" || args.status === "lost")) {
      const patch = args.status === "won"
        ? { amount_recovered: h.amount, amount_open: 0, resolved_date: args.resolvedDate, updated_at: new Date().toISOString() }
        : { amount_recovered: 0, amount_open: h.amount, resolved_date: args.resolvedDate, updated_at: new Date().toISOString() };
      await dc.updateOne({ _id: result.recordId }, { $set: patch } as unknown as UpdateFilter<DisputeRecord>);
    }
  }
  return { ok: true, halves, posted, skipped };
}
