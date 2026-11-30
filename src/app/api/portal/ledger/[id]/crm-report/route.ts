// "Add CRM Balance Report" → one ledger entry.
//
// Tech report:     pulls /api/balance-report for one technician.
// Location report: TRUE roll-up — finds every technician in the area and sums
//                  each one's location-mode report. Either way we reuse the
//                  existing endpoint so the numbers can't drift, and the
//                  headline is summed over CLOSED jobs (matching the report UI).

import { NextRequest, NextResponse } from "next/server";
import { coll, ensureFinanceIndexes, FINANCE_COLLECTIONS, getDb, newId } from "@/lib/finance-db";
import { readPortalSession } from "@/lib/portal-auth";
import { computeBalanceReport } from "@/app/api/balance-report/route";
import { arenaPrizeEffects } from "@/lib/arena-prize-report";
import { calcPaidSum, calcParts, calcJobProfit, calcTotalAfterFee, calcStandardShare, toNumber } from "@/app/api/utils/calculations";
import { ensureJobMirrorsFresh } from "@/lib/job-mirror";
import type { JobRow } from "@/types/job";
import type { LedgerEntryRecord, LedgerRecord, LedgerReportMeta } from "@/types/finance-ledger";

interface ReportRow {
  date?: string;
  status?: string;
  // Every job row carries BOTH balances in its breakdown, so one pass yields the
  // tech AND location amounts regardless of the mode we query.
  breakdown?: {
    techBalance?: number;
    techBalanceWithTips?: number;
    locationBalance?: number;
    locationBalanceWithTips?: number;
  };
}

interface TechClosed {
  date: string;
  techBalance: number;
  techBalanceWithTips: number;
  locationBalance: number;
  locationBalanceWithTips: number;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** Monday-start (Mon–Sun) week bounds, in UTC, for a YYYY-MM-DD date. */
function weekBounds(dateStr: string): { start: string; end: string } {
  const day = dateStr.slice(0, 10);
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return { start: day, end: day };
  const sinceMon = (d.getUTCDay() + 6) % 7; // Sun(0)→6, Mon(1)→0 …
  const mon = new Date(d); mon.setUTCDate(d.getUTCDate() - sinceMon);
  const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
  return { start: mon.toISOString().slice(0, 10), end: sun.toISOString().slice(0, 10) };
}

/** One technician's CLOSED job rows (both balances) + report profit, computed
 *  in-process (no HTTP round-trip; auth enforced by this route's session gate). */
async function fetchTechRows(tech: string, start: string, end: string): Promise<{ closed: TechClosed[]; profit: number }> {
  const snap = await computeBalanceReport({ startDateStr: start, endDateStr: end, techFilter: tech, mode: "location" });
  const rows = Array.isArray(snap.rows) ? (snap.rows as ReportRow[]) : [];
  const closed = rows.filter((j) => (j.status ?? "") === "Closed").map((j) => ({
    date: String(j.date ?? "").slice(0, 10),
    techBalance: Number(j.breakdown?.techBalance) || 0,
    techBalanceWithTips: Number(j.breakdown?.techBalanceWithTips) || 0,
    locationBalance: Number(j.breakdown?.locationBalance) || 0,
    locationBalanceWithTips: Number(j.breakdown?.locationBalanceWithTips) || 0,
  }));
  return { closed, profit: Number(snap.totals?.profit) || 0 };
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await readPortalSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const { id } = await params;
    await ensureFinanceIndexes();

    const ledger = await coll<LedgerRecord>(FINANCE_COLLECTIONS.ledger).findOne({ _id: id });
    if (!ledger) return NextResponse.json({ error: "Ledger not found" }, { status: 404 });

    const body = (await req.json()) as Record<string, unknown>;
    const mode = body.mode === "location" ? "location" : body.mode === "provider" ? "provider" : "tech";
    // Multi-select: `subjects` (array of techs, or locations) → ONE combined
    // entry. Falls back to the legacy single `subject_name`.
    const subjectsRaw = Array.isArray(body.subjects)
      ? body.subjects
      : (body.subject_name != null ? [body.subject_name] : []);
    const subjects = [...new Set(subjectsRaw.map((x) => String(x).trim()).filter(Boolean))];
    const start = String(body.period_start ?? "").trim();
    const end = String(body.period_end ?? "").trim();
    const includeTips = body.include_tips === true || body.include_tips === "true";

    if (subjects.length === 0) return NextResponse.json({ error: "Select at least one technician / location / provider" }, { status: 400 });
    if (!start || !end) return NextResponse.json({ error: "Date range is required" }, { status: 400 });

    // ── Provider report ────────────────────────────────────────────────────
    // Σ provider share (provider % × job profit) over Closed + X-close jobs in
    // range. Posted as NEGATIVE (the company owes the provider their cut). Same
    // per-job math as /api/report?type=provider (computeBasicFinancials).
    if (mode === "provider") {
      const db = await getDb();
      await ensureJobMirrorsFresh().catch(() => {});
      const jobs = await db.collection<JobRow>("Job").find({
        provider: { $in: subjects },
        statusCanonical: { $in: ["Closed", "X close"] },
        date: { $gte: start, $lte: end },
      } as never).toArray();

      const provDocs = await db.collection("Provider").find({ _id: { $in: subjects } } as never).toArray();
      const provPct = new Map<string, number>();
      provDocs.forEach((p) => provPct.set(String((p as { _id?: unknown })._id), toNumber((p as { profitPercent?: unknown }).profitPercent)));

      const provider_jobs = jobs.map((j) => {
        const job = j as JobRow;
        const providerPercent = provPct.get(String(job.provider)) ?? 0;
        const totalProfit = calcJobProfit(calcTotalAfterFee(job), calcParts(job));
        const share = calcStandardShare(totalProfit, providerPercent);
        return {
          date: String(job.date ?? "").slice(0, 10),
          address: String(job.address ?? ""),
          provider: String(job.provider ?? ""),
          tech: String(job.tech ?? ""),
          total_payment: round2(calcPaidSum(job)),
          total_profit: round2(totalProfit),
          provider_share: round2(share),
        };
      }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

      const providerShareSum = round2(provider_jobs.reduce((s, r) => s + r.provider_share, 0));
      const totalProfitSum = round2(provider_jobs.reduce((s, r) => s + r.total_profit, 0));
      const posted = round2(-providerShareSum); // company owes the provider their cut

      const meta: LedgerReportMeta = {
        mode: "provider",
        subject_name: subjects.join(", "),
        period_start: start,
        period_end: end,
        balance: posted,
        balance_with_tips: posted,
        include_tips: false,
        job_count: provider_jobs.length,
        profit: totalProfitSum,
        provider_share: providerShareSum,
        provider_jobs,
      };

      const doc: LedgerEntryRecord = {
        _id: newId("len"),
        ledger_id: id,
        type: "report",
        date: end,
        amount: posted,
        description: `CRM Provider Report · ${subjects.join(", ")} · ${start} → ${end} · provider share ${providerShareSum.toFixed(2)}`,
        report_meta: meta,
        source: "crm",
        created_at: new Date().toISOString(),
        created_by: session.name,
      };
      await coll<LedgerEntryRecord>(FINANCE_COLLECTIONS.ledgerEntry).insertOne(doc);
      return NextResponse.json({ row: doc }, { status: 201 });
    }

    // Which technicians the report covers: the selected techs, or every tech in
    // any of the selected locations.
    let techNames: string[];
    if (mode === "tech") {
      techNames = [...subjects];
    } else {
      const db = await getDb();
      const allTechs = await db.collection("Technician").find({}).toArray();
      const wanted = new Set(subjects.map((s) => s.toLowerCase()));
      techNames = [...new Set(
        allTechs
          .filter((t) => wanted.has(String((t as { location?: unknown }).location ?? "").trim().toLowerCase()))
          .map((t) => String((t as { _id?: unknown; name?: unknown })._id ?? (t as { name?: unknown }).name ?? ""))
          .filter(Boolean),
      )];
      if (techNames.length === 0) {
        return NextResponse.json({ error: `No technicians found in the selected location(s): ${subjects.join(", ")}.` }, { status: 404 });
      }
    }

    // Bucket closed jobs into Mon–Sun weeks → per technician → summed tech AND
    // location balances (both come from each job's breakdown).
    type Agg = { tech_balance: number; tech_balance_with_tips: number; location_balance: number; location_balance_with_tips: number; job_count: number };
    const weekEnds = new Map<string, string>();
    const weekMap = new Map<string, Map<string, Agg>>();
    let profit = 0, jobCount = 0;
    let hTech = 0, hTechTips = 0, hLoc = 0, hLocTips = 0;

    const reps = await Promise.all(
      techNames.map((name) => fetchTechRows(name, start, end).then((r) => ({ name, r })).catch(() => ({ name, r: null as { closed: TechClosed[]; profit: number } | null }))),
    );
    for (const { name, r } of reps) {
      if (!r) continue;
      profit += r.profit;
      for (const row of r.closed) {
        const { start: ws, end: we } = weekBounds(row.date);
        weekEnds.set(ws, we);
        let wk = weekMap.get(ws); if (!wk) { wk = new Map(); weekMap.set(ws, wk); }
        let agg = wk.get(name);
        if (!agg) { agg = { tech_balance: 0, tech_balance_with_tips: 0, location_balance: 0, location_balance_with_tips: 0, job_count: 0 }; wk.set(name, agg); }
        agg.tech_balance += row.techBalance;
        agg.tech_balance_with_tips += row.techBalanceWithTips;
        agg.location_balance += row.locationBalance;
        agg.location_balance_with_tips += row.locationBalanceWithTips;
        agg.job_count += 1;
        jobCount += 1;
        hTech += row.techBalance; hTechTips += row.techBalanceWithTips;
        hLoc += row.locationBalance; hLocTips += row.locationBalanceWithTips;
      }
    }

    const weeks = [...weekMap.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([ws, tm]) => ({
        week_start: ws,
        week_end: weekEnds.get(ws) ?? ws,
        techs: [...tm.entries()]
          .map(([name, a]) => ({
            name,
            tech_balance: round2(a.tech_balance),
            tech_balance_with_tips: round2(a.tech_balance_with_tips),
            location_balance: round2(a.location_balance),
            location_balance_with_tips: round2(a.location_balance_with_tips),
            job_count: a.job_count,
          }))
          .sort((x, y) => x.name.localeCompare(y.name)),
      }));

    // 317 LIVE ARENA prizes dated in the range (posted by the owner after approving a
    // week): tech side −prize, location side +the location manager's share. They are
    // part of the report's final balance, so the ledger entry includes them (owner
    // decision 2026-11-30). If they cannot be read, refuse rather than post a wrong amount.
    const prizeReads = await Promise.all(techNames.map(async (name) => ({ name, e: await arenaPrizeEffects(name, start, end) })));
    const unreadable = prizeReads.filter((x) => !x.e.available).map((x) => x.name);
    if (unreadable.length) {
      return NextResponse.json({ error: `317 LIVE ARENA prizes could not be loaded for ${unreadable.join(", ")}. Nothing was added; try again in a minute.` }, { status: 503 });
    }
    const prizeLines = prizeReads.flatMap(({ name, e }) => {
      const byId = new Map<string, { tech: string; date: string; label: string; tech_effect: number; location_effect: number }>();
      for (const l of e.tech.lines) byId.set(l.creditId, { tech: name, date: l.date, label: l.label, tech_effect: l.balanceEffect, location_effect: 0 });
      for (const l of e.location.lines) {
        const x = byId.get(l.creditId) ?? { tech: name, date: l.date, label: l.label, tech_effect: 0, location_effect: 0 };
        x.location_effect = l.balanceEffect;
        byId.set(l.creditId, x);
      }
      return [...byId.values()];
    });
    const prizeTech = round2(prizeLines.reduce((s, l) => s + l.tech_effect, 0));
    const prizeLoc = round2(prizeLines.reduce((s, l) => s + l.location_effect, 0));
    hTech += prizeTech; hTechTips += prizeTech;
    hLoc += prizeLoc; hLocTips += prizeLoc;

    // Headline uses the ledger's own mode (location ledger → location balance).
    const balance = mode === "location" ? hLoc : hTech;
    const balanceWithTips = mode === "location" ? hLocTips : hTechTips;

    const meta: LedgerReportMeta = {
      mode,
      subject_name: subjects.join(", "),
      period_start: start,
      period_end: end,
      balance: round2(balance),
      balance_with_tips: round2(balanceWithTips),
      include_tips: includeTips,
      job_count: jobCount,
      profit: round2(profit),
      tech_count: mode === "location" ? techNames.length : null,
      weeks,
      ...(prizeLines.length ? { arena_prizes: { lines: prizeLines.map((l) => ({ ...l, tech_effect: round2(l.tech_effect), location_effect: round2(l.location_effect) })), tech_total: prizeTech, location_total: prizeLoc } } : {}),
    };

    const amount = round2(includeTips ? balanceWithTips : balance);
    const label = mode === "location" ? "Location" : "Tech";
    const subjectList = subjects.join(", ");
    const subjectNote = mode === "location" && meta.tech_count != null
      ? `${subjectList} (${meta.tech_count} techs)`
      : subjectList;
    const doc: LedgerEntryRecord = {
      _id: newId("len"),
      ledger_id: id,
      type: "report",
      date: end,
      amount,
      description: `CRM ${label} Report · ${subjectNote} · ${start} → ${end}` +
        (includeTips ? " (incl. tips)" : "") +
        (prizeLines.length ? ` · incl. 317 LIVE ARENA prizes ${(mode === "location" ? prizeLoc : prizeTech).toFixed(2)}` : ""),
      report_meta: meta,
      source: "crm",
      created_at: new Date().toISOString(),
      created_by: session.name,
    };

    await coll<LedgerEntryRecord>(FINANCE_COLLECTIONS.ledgerEntry).insertOne(doc);
    return NextResponse.json({ row: doc }, { status: 201 });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to add CRM report" },
      { status: 400 },
    );
  }
}
