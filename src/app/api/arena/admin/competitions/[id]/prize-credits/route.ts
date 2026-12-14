// 317 LIVE ARENA · record an APPROVED official week's prizes (Arena only since 2026-12-14;
// the Balance Reports no longer read them, see PRIZES_IN_BALANCE_REPORT).
//   GET   preview: every winner, the CRM technician and location, the location manager
//         charged (the week's rules share, default 50%), what blocks posting, and what is posted.
//   POST  { action: "post", techChoice?: {competitorId: crmName}, companyPaysFull?: [competitorId] }
//         { action: "void", creditId, reason }
// OWNER ONLY for POST (the settings' owner id, as for approval). Insert-only per winner;
// a mistake is voided with a reason, never deleted. Audited. Credits are stored in the
// Arena database; the CRM reports only read them. Never writes CRM collections.
import { getMongoClient } from "@/lib/mongo";
import { arenaRoute, body, BadRequest, str } from "../../../_lib";
import { currentSettings, ArenaAuthorizationError, ArenaStateError } from "@/lib/arena/config-store";
import { creditDocs, insertPrizeCredits, listPrizeCredits, planPrizeCredits, voidPrizeCredit, PRIZE_CREDIT_COLLECTION } from "@/lib/arena/prize-credits";
import type { ArenaContexts } from "@/lib/arena/admin-service";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

async function context(ctx: ArenaContexts, id: string) {
  const lc = ctx.lifecycle;
  const c = await lc.config.store.competitions.findOne({ _id: id });
  if (!c) throw new BadRequest("no competition with that id");
  if (c.beta === true) throw new ArenaStateError("a LIVE BETA week has no official prizes to post");
  const result = await lc.lc.results.findOne({ _id: id });
  if (!result || c.status !== "approved") throw new ArenaStateError("prizes can be posted only after the week's winners are approved");
  const rv = await lc.config.store.ruleVersions.findOne({ _id: result.ruleVersionId });
  if (!rv) throw new ArenaStateError("the approved week's rules are missing");
  // CRM reads: mappings and technicians through the Arena's read-only user; locations through the CRM app (read only).
  const maps = await ctx.crmDb.collection("TechNameMapping").find({}, { projection: { supabaseUserId: 1, crmTechNames: 1 } }).toArray();
  const techs = await ctx.crmDb.collection("Technician").find({}, { projection: { location: 1 } }).toArray();
  const crm = (await getMongoClient()).db("ag");
  const locations = await crm.collection("Location").find({}, { projection: { areaManagerName: 1 } }).toArray();
  return {
    c, result, rv,
    crmNames: Object.fromEntries(maps.map((m) => [String(m.supabaseUserId), (m.crmTechNames as string[] | undefined) ?? []])),
    techLocation: Object.fromEntries(techs.map((t) => [String(t._id), typeof t.location === "string" ? t.location : ""])),
    locationManager: Object.fromEntries(locations.map((l) => [String(l._id), typeof l.areaManagerName === "string" ? l.areaManagerName : null])),
    existing: await listPrizeCredits(ctx.arenaDb, { competitionId: id }),
  };
}

function plan(x: Awaited<ReturnType<typeof context>>, techChoice?: Record<string, string>, companyPaysFull?: string[]) {
  return planPrizeCredits({
    competitionId: x.c._id, weekStart: x.c.weekStart, approvedAt: x.result.approvedAt, resultContentHash: x.result.contentHash,
    rules: x.rv.rules,
    winners: x.result.standings.map((s) => ({ competitorId: s.competitorId, displayName: s.displayName, prizeCents: s.prizeCents, prizePosition: s.prizePosition, wonMostImproved: s.wonMostImproved })),
    crmNames: x.crmNames, techLocation: x.techLocation, locationManager: x.locationManager, existing: x.existing, techChoice, companyPaysFull,
  });
}

export async function GET(_req: Request, p: P) {
  return arenaRoute("arena:console:view", async ({ ctx, session }) => {
    const { id } = await p.params;
    const x = await context(ctx, id);
    const s = await currentSettings(ctx.config);
    return { isOwner: s.ownerUserId === session.userId, plan: plan(x), credits: x.existing };
  });
}

export async function POST(req: Request, p: P) {
  return arenaRoute("arena:review:edit", async ({ ctx, session }) => {
    const { id } = await p.params;
    const s = await currentSettings(ctx.config);
    if (s.ownerUserId !== session.userId) throw new ArenaAuthorizationError("only the owner can post or void prize credits");
    const b = await body(req);
    const now = ctx.config.now().toISOString();
    const audit = (action: string, target: string, reason: string | null, after: unknown) =>
      ctx.config.store.audit.insertOne({ _id: ctx.config.newId("aaud"), at: now, action, target, by: session.userId, reason, before: null, after } as never);
    if (b.action === "void") {
      const creditId = str(b.creditId, "creditId");
      const reason = str(b.reason, "reason").trim();
      if (reason.length < 3) throw new BadRequest("a reason is required");
      const d = await voidPrizeCredit(ctx.arenaDb, creditId, session.userId, reason, now);
      if (!d || d.competitionId !== id) throw new ArenaStateError("no posted (not voided) prize credit with that id in this week");
      await audit("prize_credit.void", `${PRIZE_CREDIT_COLLECTION}:${creditId}`, reason, { voided: true });
      return { voided: creditId };
    }
    if (b.action === "redate") {
      // Owner 2026-12-01: move credits posted under the old dating rule to the competition week's Sunday:
      // void each (audited, with this reason) and post it again with the current rule.
      const x0 = await context(ctx, id);
      const target = plan(x0).creditDate;
      const stale = x0.existing.filter((d) => !d.voided && d.creditDate !== target);
      for (const d of stale) {
        await voidPrizeCredit(ctx.arenaDb, d._id, session.userId, `Moved to the competition week (${target})`, now);
        await audit("prize_credit.void", `${PRIZE_CREDIT_COLLECTION}:${d._id}`, `Moved to the competition week (${target})`, { voided: true });
      }
      const x1 = await context(ctx, id);
      const choice = Object.fromEntries(stale.map((d) => [d.competitorId, d.crmTech]));
      const paysFull = stale.filter((d) => !d.areaManagerName).map((d) => d.competitorId);
      const pl1 = plan(x1, choice, paysFull);
      const docs1 = creditDocs(pl1, { competitionId: id, weekStart: x1.c.weekStart, resultContentHash: x1.result.contentHash, postedBy: session.userId, postedAt: now }, x1.existing);
      const out1 = await insertPrizeCredits(ctx.arenaDb, docs1);
      for (const d of docs1.filter((d) => out1.inserted.includes(d._id)))
        await audit("prize_credit.post", `${PRIZE_CREDIT_COLLECTION}:${d._id}`, `Moved to the competition week (${target})`, { crmTech: d.crmTech, amountCents: d.amountCents, areaManagerName: d.areaManagerName, lmChargeCents: d.lmChargeCents, creditDate: d.creditDate });
      return { moved: stale.length, inserted: out1.inserted, creditDate: target };
    }
    if (b.action !== "post") throw new BadRequest("action must be post, void or redate");
    const techChoice = b.techChoice && typeof b.techChoice === "object" ? (b.techChoice as Record<string, string>) : undefined;
    const companyPaysFull = Array.isArray(b.companyPaysFull) ? (b.companyPaysFull as unknown[]).map(String) : undefined;
    const x = await context(ctx, id);
    const pl = plan(x, techChoice, companyPaysFull);
    const blocked = pl.lines.filter((l) => !l.posted && l.problems.length);
    if (blocked.length) throw new ArenaStateError(`resolve first: ${blocked.map((l) => `${l.displayName}: ${l.problems.join("; ")}`).join(" | ")}`);
    const docs = creditDocs(pl, { competitionId: id, weekStart: x.c.weekStart, resultContentHash: x.result.contentHash, postedBy: session.userId, postedAt: now }, x.existing);
    if (!docs.length) return { inserted: [], skipped: [], message: "every prize of this week is already posted" };
    const out = await insertPrizeCredits(ctx.arenaDb, docs);
    for (const d of docs.filter((d) => out.inserted.includes(d._id)))
      await audit("prize_credit.post", `${PRIZE_CREDIT_COLLECTION}:${d._id}`, null, { crmTech: d.crmTech, amountCents: d.amountCents, areaManagerName: d.areaManagerName, lmChargeCents: d.lmChargeCents, creditDate: d.creditDate });
    return out;
  });
}
