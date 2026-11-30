// GET ?kind=&status=: review cases, launch readiness, and the verified people
//   an identity case may be attached to (chosen explicitly, never guessed).
// POST { firstWeek?, weeks? }: scan CRM weeks (read-only) for new cases.
import { arenaRoute, body, BadRequest } from "../_lib";
import { readiness, type ReviewKind, type ReviewStatus } from "@/lib/arena/review";
import { lastCompletedWeek, scanForReview } from "@/lib/arena/admin-service";
import { ARENA_COLLECTIONS, loadMappings } from "@/lib/arena/mongo-store";
import { SEED_STANDARD_WEEK } from "@/lib/arena/config";
import { addDays, isMonday } from "@/lib/arena/week";
import type { ArenaRules } from "@/lib/arena/types";
import { jobDetails, jobsOfTech, sharedDuplicateKeys, type JobDetail } from "@/lib/arena/job-source";
import type { DuplicateCaseData, IdentityCaseData } from "@/lib/arena/review";

/** What the review screen shows for one job (admin only; never the customer's name or phone). */
const view = (d: JobDetail) => ({
  id: d.id, date: d.now?.date ?? null, invoiceNumber: d.invoiceNumber, address: d.address, payments: d.payments,
  tech: d.now?.tech ?? null, location: d.now?.location ?? null, status: d.now?.status ?? null, profit: d.now?.profit ?? null, deleted: !d.now,
});
const IDENTITY_SAMPLE = 15;

export const dynamic = "force-dynamic";
const KINDS: ReviewKind[] = ["duplicate_group", "identity_name", "display_name"];
const STATUSES: ReviewStatus[] = ["open", "pending_owner", "resolved"];

export async function GET(req: Request) {
  return arenaRoute("arena:console:view", async ({ ctx }) => {
    const sp = new URL(req.url).searchParams;
    const f: Record<string, unknown> = {};
    const kind = sp.get("kind");
    if (kind && KINDS.includes(kind as ReviewKind)) f.kind = kind;
    const status = sp.get("status");
    if (status && STATUSES.includes(status as ReviewStatus)) f.status = status;
    const [cases, ready, mappings] = await Promise.all([
      ctx.arenaDb.collection(ARENA_COLLECTIONS.reviewCases).find(f).sort({ kind: 1, status: 1, _id: 1 }).limit(500).toArray(),
      readiness(ctx.review),
      loadMappings(ctx.crmDb),
    ]);
    const people = mappings
      .filter((m) => m.supabaseUserId)
      .map((m) => ({ id: m.supabaseUserId, name: m.supabaseFullName ?? "", crmNames: m.crmTechNames ?? [] }))
      .sort((a, b) => a.name.localeCompare(b.name));
    // Job details for the screen and the WhatsApp message (current CRM values, read-only).
    const dupIds = cases.filter((c) => c.kind === "duplicate_group").flatMap((c) => (c.data as DuplicateCaseData).jobs.map((j) => j.id));
    const details = await jobDetails(ctx.crmDb, [...new Set(dupIds)]);
    const byId = new Map(details.map((d) => [d.id, d]));
    const jobInfo = Object.fromEntries(details.map((d) => [d.id, view(d)]));
    const matchedOn: Record<string, ("phone" | "address" | "invoice")[]> = {};
    for (const c of cases.filter((c) => c.kind === "duplicate_group"))
      matchedOn[String(c._id)] = sharedDuplicateKeys((c.data as DuplicateCaseData).jobs.map((j) => byId.get(j.id)?.now ?? null));
    const identityJobs: Record<string, ReturnType<typeof view>[]> = {};
    for (const c of cases.filter((c) => c.kind === "identity_name" && c.status !== "resolved")) {
      const weeks = [...(c.weeks as string[])].sort();
      if (!weeks.length) continue;
      const list = await jobsOfTech(ctx.crmDb, (c.data as IdentityCaseData).crmName, weeks[0], addDays(weeks[weeks.length - 1], 7), IDENTITY_SAMPLE);
      identityJobs[String(c._id)] = list.map(view);
    }
    return { cases, readiness: ready, people, jobInfo, matchedOn, identityJobs };
  });
}

export async function POST(req: Request) {
  return arenaRoute("arena:review:edit", async ({ session, ctx }) => {
    const b = await body(req);
    // 12 = the 8 scored weeks plus the 4-week Most Improved baseline before them.
    const weeks = b.weeks === undefined ? 12 : Number(b.weeks);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 26) throw new BadRequest("scan 1 to 26 weeks");
    const first = typeof b.firstWeek === "string" ? b.firstWeek : addDays(lastCompletedWeek(), -7 * (weeks - 1));
    if (!isMonday(first)) throw new BadRequest("the scan must start on a Monday");
    // Detection uses the standard template's rules when one exists, else the seed.
    const t = await ctx.arenaDb.collection(ARENA_COLLECTIONS.templates).findOne({ templateId: "standard", current: true });
    const rules = (t?.rules as ArenaRules | undefined) ?? SEED_STANDARD_WEEK;
    return scanForReview(ctx, rules, first, weeks, session.userId);
  });
}
