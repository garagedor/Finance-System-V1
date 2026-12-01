// Manage Technicians: the owner-controlled Arena participation list.
// See src/lib/arena/participation.ts.
// GET: every verified person (TechNameMapping) and every CRM Technician record,
//      with stable ids, location, Arena participation, review flags, the last
//      known Weekly Balance account state and the app-access (allowlist) state,
//      plus the participation audit. Read-only.
// POST { location, status, reason }: exclude or re-include a whole location (owner
//      2026-12-01): everyone whose location it is is left out, until re-included.
// POST { competitorId, status: "excluded" | "included", reason }: exclude or
//      re-include one verified person. Owner-only inside the store (settings
//      owner) on top of arena:rules:edit; a reason is always required. Matched
//      by competitor id only. There is no technician route for this.
import { arenaRoute, body, str, BadRequest } from "../_lib";
import { ARENA_COLLECTIONS, loadMappingFor, loadMappings, loadTechnicians, participationCollection } from "@/lib/arena/mongo-store";
import { competitorsInLocations, excludedLocationNames, listParticipation, LOCATION_PREFIX, participationId, participationRoster, setLocationParticipation, setParticipation } from "@/lib/arena/participation";
import { reviewDecisions } from "@/lib/arena/review";
import { rosterNames } from "@/lib/arena/identity";
import { keepLiveWarm } from "@/lib/arena/lifecycle";

export const dynamic = "force-dynamic";

export async function GET() {
  return arenaRoute("arena:console:view", async ({ session, ctx }) => {
    const [mappings, technicians, docs, decisions, accounts, access, audit, settings] = await Promise.all([
      loadMappings(ctx.crmDb),
      loadTechnicians(ctx.crmDb),
      listParticipation(participationCollection(ctx.arenaDb)),
      reviewDecisions(ctx.review),
      ctx.arenaDb.collection(ARENA_COLLECTIONS.accountStatus).find({}).toArray(),
      ctx.arenaDb.collection(ARENA_COLLECTIONS.techAccess).find({}).toArray(),
      ctx.arenaDb
        .collection(ARENA_COLLECTIONS.audit)
        .find({ action: { $in: ["participation.exclude", "participation.include", "participation.location.exclude", "participation.location.include"] } })
        .sort({ at: -1 })
        .limit(200)
        .toArray(),
      ctx.config.store.settings.findOne({ current: true }),
    ]);
    const rows = participationRoster({
      mappings,
      technicians,
      docs,
      overrides: decisions.overrides,
      publicNames: rosterNames(mappings, technicians, decisions.displayNames),
      accounts: accounts as never,
      access: access as never,
    });
    // Locations: every CRM Technician location, how many verified people are there, and whether it is excluded.
    const excludedLocs = await excludedLocationNames(participationCollection(ctx.arenaDb));
    const locDocs = new Map(docs.filter((d) => d._id.startsWith(LOCATION_PREFIX)).map((d) => [d._id.slice(LOCATION_PREFIX.length), d]));
    const names = [...new Set(technicians.map((t) => (t.location ?? "").trim()).filter(Boolean))].sort();
    const locations = names.map((name) => {
      const d = locDocs.get(name);
      return {
        name, people: competitorsInLocations(mappings, technicians, [name]).length,
        excluded: d?.status === "excluded", decision: d && d.status === "excluded" ? { reason: d.reason, by: d.by, at: d.at } : null,
      };
    });
    const viaLocation = new Set(competitorsInLocations(mappings, technicians, excludedLocs));
    for (const r of rows) if (r.competitorId && viaLocation.has(r.competitorId) && r.status !== "excluded") r.flags.push("Out of the Arena: their location is excluded");
    return {
      isOwner: !!settings && settings.ownerUserId === session.userId,
      rows,
      locations,
      excludedCount: rows.filter((r) => r.status === "excluded" || (r.competitorId && viaLocation.has(r.competitorId))).length,
      // The CRM has no reliable active/inactive field (Technician: _id, profitPercent,
      // pastRates, location; TechNameMapping: supabaseUserId, supabaseFullName,
      // crmTechNames, updatedAt), so there is no CRM status column and no suggestion.
      crmStatusField: null,
      audit,
    };
  });
}

export async function POST(req: Request) {
  return arenaRoute("arena:rules:edit", async ({ session, ctx }) => {
    const b = await body(req);
    const reason = str(b.reason, "reason");
    if (b.status !== "excluded" && b.status !== "included") throw new BadRequest("status must be excluded or included");
    if (typeof b.location === "string") {
      const technicians = await loadTechnicians(ctx.crmDb);
      const knownLocations = [...new Set(technicians.map((t) => (t.location ?? "").trim()).filter(Boolean))];
      const out = await setLocationParticipation(ctx.lifecycle, participationCollection(ctx.arenaDb), {
        location: b.location, status: b.status, reason, by: session.userId, knownLocations,
      });
      if (out.changed) {
        try { await keepLiveWarm(ctx.lifecycle); }
        catch (e) { console.warn("[arena] recompute after a location change failed:", e instanceof Error ? e.message : e); }
      }
      return out;
    }
    const id = participationId(b.competitorId);
    if (!id) throw new BadRequest("competitorId must be the Weekly Balance user id of a verified technician");
    const m = await loadMappingFor(ctx.crmDb, id);
    const person = m && m.supabaseUserId === id ? { crmNames: (m.crmTechNames ?? []).filter((n) => typeof n === "string" && !!n) } : null;
    const out = await setParticipation(ctx.lifecycle, participationCollection(ctx.arenaDb), {
      competitorId: id, status: b.status, reason, by: session.userId, person,
    });
    // Recompute the running week now, so nobody keeps seeing the old list (best
    // effort: the snapshot is already invalidated, so the next read recomputes anyway).
    if (out.changed) {
      try {
        await keepLiveWarm(ctx.lifecycle);
      } catch (e) {
        console.warn("[arena] recompute after a participation change failed:", e instanceof Error ? e.message : e);
      }
    }
    return out;
  });
}
