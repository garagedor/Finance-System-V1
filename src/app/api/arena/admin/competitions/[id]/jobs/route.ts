// GET ?competitor=<id>: the jobs one competitor was scored on in this week's shown
// snapshot (approved → the approved snapshot; else review / provisional / live).
// Read-only drill-down for the Control Center (admin only). Returns date, status, invoice
// number, profit, the service address and payment methods (owner decision 2026-11-30);
// never the customer's name or phone number. Address/payments are the CRM's current values.
import { arenaRoute, BadRequest } from "../../../_lib";
import { liveSnapshot, reviewSnapshot, ruleVersionOf } from "@/lib/arena/lifecycle";
import { jobDetails } from "@/lib/arena/job-source";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export async function GET(req: Request, p: P) {
  return arenaRoute("arena:console:view", async ({ ctx }) => {
    const { id } = await p.params;
    const competitor = new URL(req.url).searchParams.get("competitor") ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(competitor)) throw new BadRequest("competitor is required");
    const lc = ctx.lifecycle;
    const c = await lc.config.store.competitions.findOne({ _id: id });
    if (!c) throw new BadRequest("no competition with that id");
    const result = await lc.lc.results.findOne({ _id: id });
    const snap = result
      ? await lc.lc.snapshots.findOne({ _id: result.snapshotId })
      : (c.status === "in_review" ? await reviewSnapshot(lc, id) : null)
        ?? await lc.lc.snapshots.findOne({ _id: `${id}:provisional` })
        ?? (c.status === "active" || c.status === "suspended" ? await liveSnapshot(lc, c, await ruleVersionOf(lc, c)) : null);
    if (!snap) return { snapshot: null, jobs: [] };
    const row = snap.result.results.find((r) => r.competitorId === competitor);
    if (!row) throw new BadRequest("that competitor is not in this week's results");
    const frozen = new Map((snap.source?.jobs ?? []).map((j) => [j.id, j]));
    const details = await jobDetails(ctx.crmDb, row.jobIds);
    const jobs = details
      .map((d) => {
        const at = frozen.get(d.id) ?? null; // what the stored snapshot scored (frozen weeks)
        const used = at ?? d.now;
        return {
          id: d.id,
          invoiceNumber: d.invoiceNumber,
          address: d.address,
          payments: d.payments,
          date: used?.date ?? null,
          status: used?.status ?? null,
          profit: used?.profit ?? null,
          // A frozen week shows what was scored; flag when the CRM has changed since.
          changedSince: !!at && (!d.now || d.now.status !== at.status || d.now.profit !== at.profit || d.now.date !== at.date || d.now.tech !== at.tech),
          deleted: !d.now,
        };
      })
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id.localeCompare(b.id));
    return {
      snapshot: { id: snap._id, kind: snap.kind, computedAt: snap.computedAt, stored: !!snap.source },
      competitor: { competitorId: row.competitorId, displayName: row.displayName, assignedJobs: row.assignedJobs, closedJobs: row.closedJobs, xCloseJobs: row.xCloseJobs, qualifyingJobs: row.qualifyingJobs },
      jobs,
    };
  });
}
