// GET ?weeks=8: week-over-week ranks and scores for the Control Center, newest
// week first, from STORED standings only (approved record, review, freeze or the
// last live snapshot). Read-only; draft / scheduled / cancelled weeks are skipped.
import { arenaRoute, BadRequest } from "../_lib";
import { buildTrend, shownStandings } from "@/lib/arena/admin-views";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return arenaRoute("arena:console:view", async ({ ctx }) => {
    const raw = new URL(req.url).searchParams.get("weeks");
    const n = raw === null ? 8 : Number(raw);
    if (!Number.isInteger(n) || n < 2 || n > 26) throw new BadRequest("weeks must be 2–26");
    const lc = ctx.lifecycle;
    const comps = (await lc.config.store.competitions.find({}).sort({ weekStart: -1 }).toArray())
      .filter((c) => !["draft", "scheduled", "cancelled"].includes(c.status))
      .slice(0, n);
    const weeks = [];
    for (const c of comps) {
      const s = await shownStandings(lc, c);
      weeks.push({ week: { weekStart: c.weekStart, status: c.status, beta: c.beta === true, kind: s.kind }, rows: s.rows });
    }
    return buildTrend(weeks);
  });
}
