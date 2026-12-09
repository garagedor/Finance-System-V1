import "server-only";
import { getDb } from "@/lib/finance-db";

// Mirror a verified ScanPay dispute into the CRM `Dispute` collection so it
// shows on the CRM Disputes report (which joins Dispute → Job for all job info).
// Deterministic _id = scanpay_<disputeId> → idempotent upsert / natural dedup.
// Called on Verify AND by the scheduled sync (so a status change — e.g. Needs
// Response → Lost/Won — flows through to the report automatically).

const day = (iso: string | null | undefined): string => (iso ? String(iso).slice(0, 10) : "");

export async function upsertCrmDispute(opts: {
  disputeId: string;
  jobId: string;
  amount: number;
  disputedAt: string | null;
  statusRaw: string;
  outcome: string;              // won | lost | pending
  resolvedAt: string | null;
  respondBy?: string | null;
}): Promise<void> {
  const db = await getDb();
  const Dispute = db.collection<{ _id: string; [k: string]: unknown }>("Dispute");
  await Dispute.updateOne(
    { _id: `scanpay_${opts.disputeId}` },
    { $set: {
      jobId: opts.jobId,
      totalDisputed: opts.amount,
      disputeDate: day(opts.disputedAt),
      dueDate: day(opts.respondBy),
      status: opts.statusRaw || "",
      dateLost: opts.outcome === "lost" ? day(opts.resolvedAt) : "",
      isTechOffset: false,
      isPrOffset: false,
      scanpayDisputeId: opts.disputeId,
      source: "scanpay",
      updated_at: new Date().toISOString(),
    } },
    { upsert: true },
  );
}

export async function removeCrmDispute(disputeId: string): Promise<void> {
  const db = await getDb();
  // Also clears the extra rows a split job writes (see mirrorCrmDispute).
  await db.collection("Dispute").deleteMany({
    $or: [{ _id: `scanpay_${disputeId}` }, { scanpayDisputeId: disputeId, source: "scanpay" }],
  } as never);
}

/**
 * Mirror one inbox dispute onto the CRM Disputes report.
 *
 * Unsplit: one row on the matched job for the full amount (as before).
 * Split job (lib/dispute-split): one row PER HALF, each on its own job for its
 * own share, so each provider's report shows its half. The first half keeps
 * the original row id; the others get `scanpay_<id>__<jobId>`. Rows for halves
 * that are no longer part of the split are removed.
 */
export async function mirrorCrmDispute(opts: {
  disputeId: string;
  jobId: string;
  amount: number;
  split?: { halves: { jobId: string; amount: number }[] } | null;
  disputedAt: string | null;
  statusRaw: string;
  outcome: string;
  resolvedAt: string | null;
  respondBy?: string | null;
}): Promise<void> {
  const halves = opts.split?.halves?.length ? opts.split.halves : [{ jobId: opts.jobId, amount: opts.amount }];
  const keep: string[] = [];
  for (let i = 0; i < halves.length; i++) {
    const h = halves[i];
    const rowId = i === 0 ? `scanpay_${opts.disputeId}` : `scanpay_${opts.disputeId}__${h.jobId}`;
    keep.push(rowId);
    await upsertCrmDisputeRow(rowId, { ...opts, jobId: h.jobId, amount: h.amount });
  }
  const db = await getDb();
  await db.collection("Dispute").deleteMany({
    scanpayDisputeId: opts.disputeId, source: "scanpay", _id: { $nin: keep },
  } as never);
}

async function upsertCrmDisputeRow(rowId: string, opts: Parameters<typeof upsertCrmDispute>[0]): Promise<void> {
  const db = await getDb();
  await db.collection<{ _id: string; [k: string]: unknown }>("Dispute").updateOne(
    { _id: rowId },
    { $set: {
      jobId: opts.jobId,
      totalDisputed: opts.amount,
      disputeDate: day(opts.disputedAt),
      dueDate: day(opts.respondBy),
      status: opts.statusRaw || "",
      dateLost: opts.outcome === "lost" ? day(opts.resolvedAt) : "",
      isTechOffset: false,
      isPrOffset: false,
      scanpayDisputeId: opts.disputeId,
      source: "scanpay",
      updated_at: new Date().toISOString(),
    } },
    { upsert: true },
  );
}
