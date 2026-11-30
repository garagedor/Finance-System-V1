// GET: the week's standings as an Excel file (.xlsx) — the same stored standings
// the Control Center shows. Read-only; no customer data (names are the Arena's
// "First L." display names).
import ExcelJS from "exceljs";
import { NextResponse } from "next/server";
import { arenaRoute, BadRequest } from "../../../_lib";
import { shownStandings } from "@/lib/arena/admin-views";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export async function GET(_req: Request, p: P) {
  return arenaRoute("arena:console:view", async ({ ctx }) => {
    const { id } = await p.params;
    const lc = ctx.lifecycle;
    const c = await lc.config.store.competitions.findOne({ _id: id });
    if (!c) throw new BadRequest("no competition with that id");
    const shown = await shownStandings(lc, c);
    const wb = new ExcelJS.Workbook();
    wb.creator = "317 LIVE ARENA";
    const ws = wb.addWorksheet(`Week ${c.weekStart}`, { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = [
      { header: "Rank", key: "rank", width: 7 },
      { header: "Technician", key: "name", width: 22 },
      { header: "Location", key: "loc", width: 18 },
      { header: "Score", key: "score", width: 9 },
      { header: "Closing score (C)", key: "c", width: 10 },
      { header: "AVG score (A)", key: "a", width: 10 },
      { header: "Jobs counted", key: "jobs", width: 9 },
      { header: "Assigned", key: "assigned", width: 9 },
      { header: "Closed", key: "closed", width: 8 },
      { header: "Closing rate", key: "cr", width: 10 },
      { header: "AVG ticket ($)", key: "avg", width: 11 },
      { header: "Jobs gate", key: "gj", width: 9 },
      { header: "AVG gate", key: "ga", width: 9 },
      { header: "Closing gate", key: "gc", width: 9 },
      { header: "All gates met", key: "elig", width: 10 },
      { header: "Prize place", key: "place", width: 9 },
      { header: "Most Improved", key: "mi", width: 10 },
      { header: `${c.beta ? "Projected prize" : "Prize"} ($)`, key: "prize", width: 10 },
    ];
    const yn = (b: boolean) => (b ? "Yes" : "No");
    for (const r of shown.rows) {
      ws.addRow({
        rank: r.rank, name: r.displayName, loc: r.location, score: Number(r.score.toFixed(2)),
        c: r.closingScore === null ? null : Number(r.closingScore.toFixed(2)), a: r.avgScore === null ? null : Number(r.avgScore.toFixed(2)),
        jobs: r.qualifyingJobs, assigned: r.assignedJobs, closed: r.closedJobs, cr: r.closingRate, avg: Math.round(r.avgTicket * 100) / 100,
        gj: yn(r.gates.jobs), ga: yn(r.gates.avgTicket), gc: yn(r.gates.closingRate), elig: yn(r.eligible),
        place: r.prizePosition, mi: r.wonMostImproved ? "Yes" : "", prize: r.prizeCents / 100,
      });
    }
    ws.getRow(1).font = { bold: true };
    ws.getColumn("cr").numFmt = "0.0%";
    ws.getColumn("avg").numFmt = "#,##0.00";
    ws.getColumn("prize").numFmt = "#,##0";
    const info = wb.addWorksheet("About");
    info.addRows([
      ["Week starting", c.weekStart], ["Status", c.status], ["LIVE BETA (no cash)", yn(c.beta === true)],
      ["Standings from", shown.kind], ["Data as of", shown.at ?? ""], ["Exported", new Date().toISOString()],
      ["Note", shown.kind === "approved" ? "Official approved result." : "Provisional: nothing is final until the owner approves."],
    ]);
    const data = (await wb.xlsx.writeBuffer()) as ArrayBuffer;
    return new NextResponse(data, {
      status: 200,
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="317-arena-${c.weekStart}-${shown.kind}.xlsx"`,
        "cache-control": "no-store",
      },
    });
  });
}
