// Act on a ScanPay inbox item.
//   { action: "confirm", jobId, party }
//        → post ONE party's slice to a ledger via the shared dispute engine.
//          "Posted" means at least one slice has been charged — not that the
//          item is finished. A posted dispute can still have its provider
//          charged afterwards, so this action is target-aware and refuses
//          only the target that is already covered.
//   { action: "ignore" }          → drop it from the queue (refused once money
//                                   has actually been posted).
//   { action: "reopen" }          → back to matched/new (does NOT unpost).
//   { action: "split-confirm", jobIds } → the matched job is one half of a
//                                   split job (lib/dispute-split); divide the
//                                   dispute across it and these other halves.
//   { action: "split-undo" }      → back to one job (refused once posted).
//
// All money math stays in postDisputeCharge — this endpoint only submits
// inputs. Which targets remain comes from lib/dispute-coverage, which reads
// the ledger entries, so a charge made from a ledger page counts here too.

import { NextRequest, NextResponse } from "next/server";
import { coll, ensureFinanceIndexes, FINANCE_COLLECTIONS } from "@/lib/finance-db";
import { readPortalSession } from "@/lib/portal-auth";
import { postDisputeCharge } from "@/lib/dispute-service";
import { coverageForInboxItem, coverageForRecord } from "@/lib/dispute-coverage";
import { canPost, TARGET_LABEL, type PostingTarget } from "@/lib/dispute-targets.ts";
import { shareFromSnapshot } from "@/lib/scanpay/share";
import { mirrorCrmDispute, removeCrmDispute } from "@/lib/scanpay/crm-dispute";
import { buildHalves, splitHasPostings, sumShares, type DisputeSplit } from "@/lib/dispute-split";
import { findSplitSiblings, loadSplitJobs } from "@/lib/dispute-split-server";
import { postSplitTarget, previewHalves, splitCoverage } from "@/lib/scanpay/split-dispute";
import type { ScanpayDisputeRecord } from "@/types/scanpay";
import type { DisputeRecord } from "@/types/finance";
import type { UpdateFilter } from "mongodb";

const dayOf = (iso: string | null): string =>
  iso ? new Date(iso).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = await readPortalSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as {
    action?: string; jobId?: string; date?: string; ledgerId?: string; party?: string; techId?: string;
    /** split-confirm: the OTHER halves of the matched job. */
    jobIds?: string[];
    /** confirm on a split job, provider target: ledger per half, by job id. */
    ledgerIds?: Record<string, string>;
  };
  const action = body.action;

  await ensureFinanceIndexes();
  const sc = coll<ScanpayDisputeRecord>(FINANCE_COLLECTIONS.scanpayDispute);
  const rec = await sc.findOne({ _id: id });
  if (!rec) return NextResponse.json({ error: "ScanPay dispute not found" }, { status: 404 });

  if (action === "ignore") {
    // Ignoring is for items that were never money. Once a slice has actually
    // been charged, parking the item would leave live ledger entries behind a
    // record that claims nothing happened — the balance would still carry the
    // charge while the inbox said it was dropped. Reverse the entries on the
    // ledger first; that is the act that undoes a charge.
    if (rec.split) {
      const cov = await splitCoverage(rec.split, rec.chargedAt ?? null);
      if (cov.anyPosted) {
        return NextResponse.json({
          error: "This split dispute is already charged on at least one half. Reverse the ledger entries first — ignoring it here would leave the money on the ledger.",
        }, { status: 409 });
      }
    } else if (rec.postedRecordId) {
      const cov = await coverageForRecord(rec.postedRecordId, "dispute");
      if (cov?.anyPosted) {
        const posted = cov.targets.filter((t) => t.posted).map((t) => t.label).join(", ");
        return NextResponse.json({
          error: `This dispute is already charged to ${posted}. Reverse the ledger entr${cov.targets.filter((t) => t.posted).length === 1 ? "y" : "ies"} first — ignoring it here would leave the money on the ledger.`,
        }, { status: 409 });
      }
    }
    await sc.updateOne({ _id: id }, { $set: { matchStatus: "ignored", updated_at: new Date().toISOString() } });
    return NextResponse.json({ ok: true, matchStatus: "ignored" });
  }

  if (action === "reopen") {
    await sc.updateOne({ _id: id }, { $set: { matchStatus: rec.matchedJobId ? "matched" : "new", updated_at: new Date().toISOString() } });
    return NextResponse.json({ ok: true, matchStatus: rec.matchedJobId ? "matched" : "new" });
  }

  // Charge tracking — mark/unmark that the parties' slices were charged for this
  // dispute (manual, independent of ledger posting).
  if (action === "charge") {
    const chargedAt = body.date ? String(body.date) : new Date().toISOString().slice(0, 10);
    await sc.updateOne({ _id: id }, { $set: { chargedAt, chargedBy: session.name, updated_at: new Date().toISOString() } });
    return NextResponse.json({ ok: true, chargedAt });
  }
  if (action === "uncharge") {
    await sc.updateOne({ _id: id }, { $set: { chargedAt: null, chargedBy: null, updated_at: new Date().toISOString() } });
    return NextResponse.json({ ok: true, chargedAt: null });
  }

  // Verify — confirm the job match (visible on the dispute report) WITHOUT posting
  // to the ledger. Recomputes the allocation for the (possibly re-picked) job.
  if (action === "verify") {
    const jobId = String(body.jobId ?? rec.matchedJobId ?? "").trim();
    if (!jobId) return NextResponse.json({ error: "Select a job to verify against" }, { status: 400 });

    // A split stays only while it is still about the same matched job.
    // Re-picking a different job drops it — unless something is posted.
    let split: DisputeSplit | null = rec.split ?? null;
    if (split && split.halves[0].jobId !== jobId) {
      if (splitHasPostings(split)) {
        return NextResponse.json({ error: "This dispute is a split job with postings. Reverse them and undo the split before picking a different job." }, { status: 409 });
      }
      split = null;
    }

    let computedShare; let computeError: string | null;
    if (split) {
      const halves = await previewHalves(split.halves, session.name);
      split = { ...split, halves };
      computedShare = sumShares(halves.map((h) => h.share));
      computeError = halves.map((h, i) => (h.computeError ? `half ${i + 1}: ${h.computeError}` : null)).filter(Boolean).join(" · ") || null;
    } else {
      const dry = await postDisputeCharge({ type: "dispute", jobId, amount: rec.amount, actor: session.name, dryRun: true });
      computedShare = dry.ok ? shareFromSnapshot(dry.snapshot) : null;
      computeError = dry.ok ? null : dry.error;
    }
    await sc.updateOne({ _id: id }, { $set: {
      matchStatus: "verified",
      matchedJobId: jobId,
      matchMethod: body.jobId && body.jobId !== rec.matchedJobId ? "manual" : (rec.matchMethod ?? "manual"),
      computedShare,
      computeError,
      split,
      updated_at: new Date().toISOString(),
    } });
    // Mirror onto the CRM Disputes report (one row per half when split).
    await mirrorCrmDispute({
      disputeId: rec.disputeId, jobId, amount: rec.amount, split,
      disputedAt: rec.disputedAt, statusRaw: rec.statusRaw, outcome: rec.outcome,
      resolvedAt: rec.resolvedAt, respondBy: rec.raw?.respondBy,
    });
    return NextResponse.json({ ok: true, matchStatus: "verified" });
  }

  // Split job — confirm the matched job is one half of a split (same lead from
  // two providers, closed once, entered as two jobs). Owner rule 2026-12-09:
  // never assumed, a person confirms; the amount is divided by what each half
  // collected and the locked formula runs on each half.
  if (action === "split-confirm") {
    const mainId = rec.matchedJobId;
    if (!mainId) return NextResponse.json({ error: "Link the dispute to a job first." }, { status: 400 });
    if (splitHasPostings(rec.split) || (!rec.split && rec.postedRecordId)) {
      return NextResponse.json({ error: "Something is already posted for this dispute. Reverse it before splitting." }, { status: 409 });
    }
    const wanted = [...new Set((body.jobIds ?? []).map(String).filter((j) => j && j !== mainId))];
    if (!wanted.length) return NextResponse.json({ error: "Choose the other half of the split." }, { status: 400 });
    // Re-check on the server: only real siblings (same day, tech, address,
    // both collected) may be joined.
    const sibs = (await findSplitSiblings([mainId])).get(mainId) ?? [];
    const bad = wanted.filter((j) => !sibs.some((s) => s.jobId === j));
    if (bad.length) return NextResponse.json({ error: `Not the same job on the same day: ${bad.join(", ")}` }, { status: 400 });

    const jobs = await loadSplitJobs([mainId, ...wanted]);
    const ordered = [mainId, ...wanted].map((j) => jobs.get(j)).filter((j): j is NonNullable<typeof j> => !!j);
    const halves = await previewHalves(buildHalves(Number(rec.amount), ordered), session.name);
    const split: DisputeSplit = { confirmedAt: new Date().toISOString(), confirmedBy: session.name, halves };
    const computeError = halves.map((h, i) => (h.computeError ? `half ${i + 1}: ${h.computeError}` : null)).filter(Boolean).join(" · ") || null;
    await sc.updateOne({ _id: id }, { $set: {
      split,
      // Confirming a split is a human decision about the match, so the sync
      // must preserve it like any verified item.
      matchStatus: "verified",
      computedShare: sumShares(halves.map((h) => h.share)),
      computeError,
      updated_at: new Date().toISOString(),
    } });
    await mirrorCrmDispute({
      disputeId: rec.disputeId, jobId: mainId, amount: rec.amount, split,
      disputedAt: rec.disputedAt, statusRaw: rec.statusRaw, outcome: rec.outcome,
      resolvedAt: rec.resolvedAt, respondBy: rec.raw?.respondBy,
    });
    return NextResponse.json({ ok: true, split });
  }
  if (action === "split-undo") {
    if (!rec.split) return NextResponse.json({ ok: true });
    if (splitHasPostings(rec.split)) {
      return NextResponse.json({ error: "A half of this split is already posted. Reverse the ledger entries first." }, { status: 409 });
    }
    const jobId = rec.split.halves[0].jobId;
    const dry = await postDisputeCharge({ type: "dispute", jobId, amount: rec.amount, actor: session.name, dryRun: true });
    await sc.updateOne({ _id: id }, { $set: {
      split: null,
      computedShare: dry.ok ? shareFromSnapshot(dry.snapshot) : null,
      computeError: dry.ok ? null : dry.error,
      updated_at: new Date().toISOString(),
    } });
    if (rec.matchStatus === "verified" || rec.matchStatus === "posted") {
      await mirrorCrmDispute({
        disputeId: rec.disputeId, jobId, amount: rec.amount, split: null,
        disputedAt: rec.disputedAt, statusRaw: rec.statusRaw, outcome: rec.outcome,
        resolvedAt: rec.resolvedAt, respondBy: rec.raw?.respondBy,
      });
    }
    return NextResponse.json({ ok: true });
  }
  if (action === "unverify") {
    await removeCrmDispute(rec.disputeId);
    await sc.updateOne({ _id: id }, { $set: { matchStatus: rec.matchedJobId ? "matched" : "new", updated_at: new Date().toISOString() } });
    return NextResponse.json({ ok: true });
  }

  if (action !== "confirm") {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }

  const jobId = String(body.jobId ?? rec.matchedJobId ?? "").trim();
  if (!jobId) return NextResponse.json({ error: "Select a job to confirm against" }, { status: 400 });

  // Which slice is being charged. Absent → the historical default, the full
  // AM figure, which the target model calls `combined`.
  const party = (["technician", "area_manager", "provider", "combined"] as const).find((p) => p === body.party);
  const target: PostingTarget = party ?? "combined";
  const ledgerId = body.ledgerId ? String(body.ledgerId) : undefined;
  const techId = body.techId ? String(body.techId) : undefined;
  const status = rec.outcome === "won" ? "won" : rec.outcome === "lost" ? "lost" : "open";

  // Split job: each half posts as its own record (lib/scanpay/split-dispute).
  if (rec.split) {
    if (body.jobId && body.jobId !== rec.split.halves[0].jobId) {
      return NextResponse.json({ error: "This dispute is a split job. Undo the split before posting against a different job." }, { status: 409 });
    }
    const r = await postSplitTarget({
      split: rec.split, party, ledgerId, ledgerIds: body.ledgerIds, techId,
      chargedAt: rec.chargedAt ?? null, actor: session.name,
      date: dayOf(rec.disputedAt), status,
      resolvedDate: status === "won" ? dayOf(rec.resolvedAt) : status === "lost" && rec.resolvedAt ? dayOf(rec.resolvedAt) : null,
      customerName: rec.customerName || undefined, address: rec.serviceAddress || undefined,
      notesPrefix: `ScanPay ${rec.disputeId} · ${rec.reason || "dispute"}`,
    });
    const halves = r.halves;
    if (halves) {
      const firstPosted = halves.find((h) => h.recordId)?.recordId ?? null;
      await sc.updateOne({ _id: id }, { $set: {
        split: { ...rec.split, halves },
        matchStatus: firstPosted ? "posted" : rec.matchStatus,
        postedRecordId: halves[0].recordId ?? firstPosted,
        computedShare: sumShares(halves.map((h) => h.share)),
        computeError: null,
        updated_at: new Date().toISOString(),
      } });
    }
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true, matchStatus: "posted", split: true, posted: r.posted, skipped: r.skipped });
  }

  // Work the split out fresh for THIS post (this job, ledger, party) instead
  // of trusting rec.computedShare. That copy is saved at sync/verify time and
  // is null when that attempt failed — e.g. no Area Manager on the location
  // (Nashville, 2026-12-09) — which read as a $0 slice and refused a valid
  // post to an explicitly chosen ledger with "share of the loss is zero".
  // A dry run writes nothing; if it refuses, its reason is the real one.
  const fresh = await postDisputeCharge({
    recordId: rec.postedRecordId ?? undefined,
    type: "dispute", jobId, amount: rec.amount,
    ledgerId, party, techId, actor: session.name, dryRun: true,
  });
  if (!fresh.ok) return NextResponse.json({ error: fresh.error }, { status: 400 });
  const freshShare = shareFromSnapshot(fresh.snapshot);

  // Already posted is no longer a reason to refuse the ITEM — only a reason to
  // refuse THIS target. The provider can still be charged after the Area
  // Manager. Coverage comes from the ledger entries, so a slice charged from
  // a ledger page is seen here exactly as one charged from the inbox.
  {
    // Checked for every item, not only linked ones. An unlinked item marked
    // charged is precisely the ambiguous historical case: something was
    // charged, nothing says what, and offering to charge it again is how the
    // same party gets billed twice.
    const cov = await coverageForInboxItem({
      postedRecordId: rec.postedRecordId ?? null,
      kind: "dispute",
      computedShare: freshShare,
      scanpayId: rec._id,
      jobId,
      amount: Number(rec.amount),
      chargedAt: rec.chargedAt ?? null,
      // Eligibility (does this job have a provider, is an AM assigned) is
      // the service's to decide — it has the job. This check exists for the
      // already-posted and under-review cases, so the parties are assumed
      // present here and the service refuses on the real ones.
      context: { hasProvider: true, hasAreaManager: true, hasTechnician: true },
    });
    {
      const verdict = canPost(cov, target);
      if (!verdict.ok) {
        return NextResponse.json({
          error: verdict.error,
          code: verdict.code,
          target,
          targetLabel: TARGET_LABEL[target],
          coverage: cov,
        }, { status: 409 });
      }
    }
  }

  // ScanPay outcome → dispute status. A won dispute records the recovery on its
  // resolution date; a lost one stays a loss; anything else is still open.
  // Post the chosen slice to the chosen ledger (same as adding the dispute
  // from inside a ledger). Omit both → the full AM charge to the job's
  // Area-Manager ledger, as before. `recordId` reuses the canonical record
  // when one already exists, so a second target attaches to the SAME dispute
  // instead of creating a parallel one.
  const result = await postDisputeCharge({
    recordId: rec.postedRecordId ?? undefined,
    type: "dispute",
    jobId,
    amount: rec.amount,
    date: dayOf(rec.disputedAt),           // FILED date → books the loss month
    status,
    customer_name: rec.customerName || undefined,
    address: rec.serviceAddress || undefined,
    notes: `ScanPay ${rec.disputeId} · ${rec.reason || "dispute"}`,
    ledgerId,
    party,
    techId,
    actor: session.name,
  });

  if (!result.ok) {
    // Surface the engine error (e.g. "No Area Manager assigned…") to the inbox.
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  // If ScanPay already resolved it, record recovery so the dashboard credits the
  // resolved month (won) — postDisputeCharge only set status, not recovery.
  const dc = coll<DisputeRecord>(FINANCE_COLLECTIONS.dispute);
  if (rec.outcome === "won") {
    const patch = {
      amount_recovered: rec.amount,
      amount_open: 0,
      resolved_date: dayOf(rec.resolvedAt),
      updated_at: new Date().toISOString(),
    };
    await dc.updateOne({ _id: result.recordId }, { $set: patch } as unknown as UpdateFilter<DisputeRecord>);
  } else if (rec.outcome === "lost") {
    const patch = {
      amount_recovered: 0,
      amount_open: rec.amount,
      resolved_date: rec.resolvedAt ? dayOf(rec.resolvedAt) : null,
      updated_at: new Date().toISOString(),
    };
    await dc.updateOne({ _id: result.recordId }, { $set: patch } as unknown as UpdateFilter<DisputeRecord>);
  }

  // One posting is enough to be Posted, and further postings never move it
  // back: the remaining targets are shown as work on the Posted row instead.
  await sc.updateOne({ _id: id }, {
    $set: {
      matchStatus: "posted",
      matchedJobId: jobId,
      matchMethod: body.jobId && body.jobId !== rec.matchedJobId ? "manual" : (rec.matchMethod ?? "manual"),
      postedRecordId: result.recordId,
      // Refresh the stored split (it may be missing or stale, see above), so
      // the inbox stops showing an old compute error.
      computedShare: shareFromSnapshot(result.snapshot),
      computeError: null,
      // Legacy single link, kept for the records that already carry it. The
      // Posted tab reads coverage from the ledger entries, not from this.
      ledgerEntryId: result.ledgerEntryId,
      updated_at: new Date().toISOString(),
    },
  });

  return NextResponse.json({
    ok: true,
    matchStatus: "posted",
    recordId: result.recordId,
    ledgerId: result.ledgerId,
    ledgerEntryId: result.ledgerEntryId,
    areaManagerName: result.areaManagerName,
    snapshot: result.snapshot,
    target: result.target,
    targetLabel: TARGET_LABEL[result.target],
    postedAmount: result.postedAmount,
    coverage: result.coverage,
  });
}
