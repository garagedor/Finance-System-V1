// Server-side PDF endpoint for the Balance Report (Tech + Location modes).
//
// Renders an OFFICIAL printable report from the underlying data — not a
// screenshot of the dashboard. Same calculation pipeline as the main
// balance-report route (calcJobBalances), so every number on the PDF
// matches the on-screen report exactly.
//
// Layout responsibilities live in src/components/pdf/{Tech,Location}ReportPdf.tsx
// — this route just gathers data and pipes a React-PDF render into a Buffer
// response with download headers.

import { NextRequest, NextResponse } from 'next/server';
import { arenaPrizeSection } from '@/lib/arena-prize-report';
import { prizeRowLabels } from '@/lib/arena/prize-labels';
import { MongoClient } from "mongodb";
import { getMongoClient } from "@/lib/mongo";
import { Document, renderToBuffer } from '@react-pdf/renderer';
import { createElement } from 'react';
import { readFile } from 'fs/promises';
import path from 'path';
import type { JobRow, Location, Technician } from '../../../../types/job';
import type { User } from '../../../../types/user';
import {
    calcJobBalances,
    toNumber,
} from '../../utils/calculations';
import { TechReportPdf, TechReportPages } from '../../../../components/pdf/TechReportPdf';
import { LocationReportPdf, LocationReportPages } from '../../../../components/pdf/LocationReportPdf';
import type { PdfReportData, PdfReportStats, PdfRow, PdfTotals } from '../../../../components/pdf/types';
import { techPctOn } from '@/lib/tech-rate';

// ── Logo loader (cached after first read) ─────────────────────────────────
// We read public/lbs-logo.png at request time, base64-encode it, and pass
// as a data URL into the PDF. react-pdf's <Image> needs the bytes either
// as a URL or a Buffer; inlining as a data URL is the safest path under
// Vercel serverless (no separate HTTP fetch from inside the render).
// Caching means we only hit the disk once per warm instance.
let cachedLogoDataUrl: string | null | undefined = undefined;
async function loadLogoDataUrl(): Promise<string | null> {
    if (cachedLogoDataUrl !== undefined) return cachedLogoDataUrl;
    const candidates = [
        path.join(process.cwd(), 'public', 'lbs-logo.png'),
        path.join(process.cwd(), 'public', 'lbs-logo.jpg'),
    ];
    for (const file of candidates) {
        try {
            const buf = await readFile(file);
            const ext = file.endsWith('.jpg') ? 'jpeg' : 'png';
            cachedLogoDataUrl = `data:image/${ext};base64,${buf.toString('base64')}`;
            return cachedLogoDataUrl;
        } catch {
            /* file missing — try next */
        }
    }
    cachedLogoDataUrl = null;
    return cachedLogoDataUrl;
}

// Force Node runtime — @react-pdf/renderer requires Node APIs that aren't
// available in Edge. PDFs aren't latency-sensitive enough to justify Edge.
export const runtime = 'nodejs';
// Several technicians in one PDF can take a while to render.
export const maxDuration = 120;

const DB_NAME = 'ag';
const JOB_COLLECTION = 'Job';
const TECH_COLLECTION = 'Technician';
const LOCATION_COLLECTION = 'Location';
const USER_COLLECTION = 'User';

type Mode = 'tech' | 'location';

let cachedClient: MongoClient | null = null;
async function getClient(): Promise<MongoClient> {
    if (cachedClient) return cachedClient;
    const client = await getMongoClient();
    await client.connect();
    cachedClient = client;
    return client;
}

const buildRowsAndTotals = (
    jobs: any[],
    techMap: Map<string, Technician>,
    locationPct: number,
    mode: Mode,
    userRoleMap: Map<string, string>,
): { rows: PdfRow[]; totals: PdfTotals } => {
    const rows: PdfRow[] = [];
    const totals: PdfTotals = {
        rowCount: 0,
        paidSum: 0, techParts: 0, companyParts: 0, lmParts: 0,
        lmCash: 0, lmCheck: 0, paymentFee: 0, lmCheckFee: 0, totalProfit: 0,
        shareAmount: 0, techPaidCash: 0,
        tipsGross: 0, tipsFee: 0, tipsTotal: 0,
        balance: 0, balanceWithTips: 0,
    };

    jobs.forEach((job: any) => {
        const techId = job.tech || '';
        const techDoc = techId ? techMap.get(techId) : undefined;
        const techPct = techPctOn(techDoc, job.date);

        const calc = calcJobBalances(job, techPct, locationPct);
        const shareAmount = mode === 'location' ? calc.locationShare : calc.techShare;
        const balance = mode === 'location' ? calc.locationBalance : calc.techBalance;
        const balanceWithTips = mode === 'location' ? calc.locationBalanceWithTips : calc.techBalanceWithTips;

        // Mirror the row's paymentMethod derivation from /api/balance-report
        // so the PDF column reads the same value as the on-screen table.
        const paymentFields = [
            { label: 'Cash',          value: toNumber(job.techPaidCash || 0) },
            { label: 'Card',          value: toNumber(job.totalPaidCard || 0) },
            { label: 'Company Check', value: toNumber(job.totalPaidCompanyCheck || 0) },
            { label: 'Finance',       value: toNumber(job.totalPaidFinance || 0) },
            { label: 'Company Cash',  value: toNumber(job.totalPaidCompanyCash || 0) },
            { label: 'LM Cash',       value: toNumber(job.lmCash || 0) },
            { label: 'LM Check',      value: toNumber(job.lmCheck || 0) },
        ].filter((p) => p.value > 0);
        const paymentMethod =
            paymentFields.length > 1 ? 'Split' :
            paymentFields.length === 1 ? paymentFields[0].label : '—';

        const approvalsRaw = Array.isArray(job.approvals)
            ? job.approvals
            : (typeof job.approvals === 'string' ? job.approvals.split(',') : []);
        const approvals = Array.from(
            new Set(approvalsRaw.map((a: any) => String(a).trim()).filter(Boolean))
        ).map((name) => ({
            name: String(name),
            role: userRoleMap.get(String(name)) || 'simple',
        }));

        const row: PdfRow = {
            id: job._id?.toString() || '',
            date: job.date || '',
            address: job.address || '',
            tech: job.tech || '',
            location: job.location || '',
            status: job.status || '',
            paymentMethod,
            paidSum: toNumber(calc.jobTotal),
            techParts: toNumber(job.techParts || 0),
            companyParts: toNumber(job.companyParts || 0),
            lmParts: toNumber(job.lmParts || 0),
            lmCash: toNumber(job.lmCash || 0),
            lmCheck: toNumber(job.lmCheck || 0),
            paymentFee: toNumber(calc.paymentFee),
            // Tech report only — zeroed in location mode so it never shows on
            // the location PDF (owner rule 2026-09-08).
            lmCheckFee: mode === 'tech' ? toNumber(calc.lmCheckFee) : 0,
            totalProfit: toNumber(calc.totalProfit),
            shareAmount: toNumber(shareAmount),
            techPaidCash: toNumber(job.techPaidCash || 0),
            tipsGross: toNumber(calc.tipsGross),
            tipsFee:   toNumber(calc.tipsFee),
            tipsTotal: toNumber(calc.tipsTotal),
            balance: toNumber(balance),
            balanceWithTips: toNumber(balanceWithTips),
            approvals,
        };
        rows.push(row);

        totals.rowCount += 1;
        totals.paidSum += row.paidSum;
        totals.techParts += row.techParts;
        totals.companyParts += row.companyParts;
        totals.lmParts += row.lmParts;
        totals.lmCash += row.lmCash;
        totals.lmCheck += row.lmCheck;
        totals.paymentFee += row.paymentFee;
        totals.lmCheckFee += row.lmCheckFee;
        totals.totalProfit += row.totalProfit;
        totals.shareAmount += row.shareAmount;
        totals.techPaidCash += row.techPaidCash;
        totals.tipsGross += row.tipsGross;
        totals.tipsFee += row.tipsFee;
        totals.tipsTotal += row.tipsTotal;
        totals.balance += row.balance;
        totals.balanceWithTips += row.balanceWithTips;
    });

    return { rows, totals };
};

const safeFilename = (s: string): string =>
    String(s || 'Report').replace(/[^A-Za-z0-9_\- ]/g, '').replace(/\s+/g, '_').slice(0, 60) || 'Report';

/** Everything one technician's report needs — same pipeline as the screen. */
async function buildReportData(
    techFilter: string,
    startDate: string,
    endDate: string,
    mode: Mode,
): Promise<PdfReportData> {
    const client = await getClient();
    const db = client.db(DB_NAME);
    const jobCol = db.collection<JobRow>(JOB_COLLECTION);
    const techCol = db.collection<Technician>(TECH_COLLECTION);
    const locationCol = db.collection<Location>(LOCATION_COLLECTION);
    const userCol = db.collection<User>(USER_COLLECTION);

    // ── Lookup maps ────────────────────────────────────────────────
    const techDocs = await techCol.find({}).toArray();
    const techMap = new Map<string, Technician>();
    techDocs.forEach((t: any) => {
        const key = t._id?.toString() || '';
        techMap.set(key, { ...(t as Technician), _id: key });
    });

    const userDocs = await userCol.find({}).toArray();
    const userRoleMap = new Map<string, string>();
    userDocs.forEach((u: any) => {
        if (u.name) userRoleMap.set(u.name, u.type || 'simple');
    });

    const techForLocation = techMap.get(techFilter);
    const locationId = techForLocation?.location || '';
    const locationDoc = locationId
        ? await locationCol.findOne({ _id: locationId as any })
        : null;
    const locationPct = (locationDoc as any)?.managerProfitPercent ?? 0;
    const appliedPct = mode === 'location'
        ? locationPct
        : (techForLocation?.profitPercent ?? 0);

    // ── Fetch jobs (same filter as the on-screen report) ───────────
    const match: Record<string, any> = { tech: techFilter };
    if (startDate || endDate) {
        match.date = {};
        if (startDate) match.date.$gte = startDate;
        if (endDate) match.date.$lte = endDate;
    }
    const allJobs = await jobCol
        .aggregate([{ $match: match }, { $sort: { date: -1, _id: -1 } }])
        .toArray();

    // ── Closed-job table data (powers the detail table + totals) ──
    const closedJobs = allJobs.filter((j: any) => (j.status || '') === 'Closed');
    const { rows, totals } = buildRowsAndTotals(closedJobs, techMap, locationPct, mode, userRoleMap);

    // ── Range-wide stats (matches the dashboard's `totals` block) ──
    // Computed across EVERY job in range (not just Closed) so the KPI
    // strip shows Assigned, Avg Ticket, Job Profit, Avg Closed Job in
    // the same numbers the user sees on screen. Per-job calc reuses
    // calcJobBalances so the math can't drift between views.
    let assignedJobs = 0;
    let jobProfitSum = 0;       // Σ totalProfit across non-X-close jobs
    let closedCount = 0;
    let closedProfitSum = 0;
    let ooaJobs = 0;            // shown, but not in Avg Ticket (owner 2026-12-20)
    const statusMap = new Map<string, number>();

    allJobs.forEach((job: any) => {
        assignedJobs += 1;
        const status = String(job.status || '').trim();
        if (status) statusMap.set(status, (statusMap.get(status) || 0) + 1);

        const techDoc = job.tech ? techMap.get(job.tech) : undefined;
        const techPct = techPctOn(techDoc, job.date);
        const calc = calcJobBalances(job, techPct, locationPct);
        const profit = toNumber(calc.totalProfit);

        if (status === 'OOA') ooaJobs += 1;
        if (status !== 'X close') jobProfitSum += profit;
        if (status === 'Closed') {
            closedCount += 1;
            closedProfitSum += profit;
        }
    });

    const stats: PdfReportStats = {
        assignedJobs,
        jobProfit: jobProfitSum,
        avgTicket: assignedJobs - ooaJobs > 0 ? jobProfitSum / (assignedJobs - ooaJobs) : 0,
        ooaJobs,
        avgClosedJob: closedCount > 0 ? closedProfitSum / closedCount : 0,
        // Sort statuses by count desc so the legend reads like the
        // dashboard's pie tooltip — biggest slice first.
        statusStats: Array.from(statusMap.entries())
            .map(([key, count]) => ({ key, count }))
            .sort((a, b) => b.count - a.count),
    };

    // Always surface both names so the brand header can label the
    // report with full context ("Location: Milwaukee · Technician:
    // Ben Zaken") regardless of which mode is active.
    const techName = techFilter;
    const locationName = locationId || '—';
    const subject = mode === 'tech' ? techName : locationName;

    const logoSrc = await loadLogoDataUrl();

    // 317 LIVE ARENA prizes as their own lines (owner 2026-12-01): rows in the table with
    // no job amounts and the prize in the Balance columns; the Balance totals include them.
    const arenaPrizes = await arenaPrizeSection(techFilter, startDate, endDate, mode === 'location' ? 'location' : 'tech');
    const prizeRows: PdfRow[] = arenaPrizes.lines.map((l) => ({
        id: `arena-prize-${l.creditId}`, date: l.date, address: prizeRowLabels(l.label)[0].replace('🏆 ', ''), tech: '', location: '', status: 'Arena prize', paymentMethod: prizeRowLabels(l.label)[1],
        paidSum: 0, techParts: 0, companyParts: 0, lmParts: 0, lmCash: 0, lmCheck: 0, paymentFee: 0, lmCheckFee: 0,
        totalProfit: 0, shareAmount: 0, techPaidCash: 0, tipsGross: 0, tipsFee: 0, tipsTotal: 0,
        balance: l.balanceEffect, balanceWithTips: l.balanceEffect, approvals: [],
    }));
    const allRows = [...rows, ...prizeRows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const allTotals: PdfTotals = { ...totals, balance: totals.balance + arenaPrizes.total, balanceWithTips: totals.balanceWithTips + arenaPrizes.total };

    const reportData: PdfReportData = {
        mode,
        subject,
        techName,
        locationName,
        startDate,
        endDate,
        appliedPct: toNumber(appliedPct),
        rows: allRows,
        totals: allTotals,
        stats,
        generatedAt: new Date().toISOString(),
        arenaPrizes,
        logoSrc,
    };
    return reportData;
}

export async function GET(req: NextRequest) {
    try {
        const { searchParams } = new URL(req.url);
        const startDate = searchParams.get('startDate') || '';
        const endDate = searchParams.get('endDate') || '';
        // One or several technicians (?tech=A&tech=B). Several → one PDF
        // holding each technician's full report, one after another.
        const techs = Array.from(new Set(searchParams.getAll('tech').map((t) => t.trim()).filter(Boolean)));
        const mode = (searchParams.get('mode') as Mode) || 'tech';

        if (techs.length === 0) {
            // The on-screen Balance Report enforces this too — without a
            // tech (which carries the location pointer), no report can be
            // built. Return 400 instead of an empty PDF.
            return NextResponse.json({ error: 'tech parameter is required' }, { status: 400 });
        }
        if (techs.length > 60) {
            return NextResponse.json({ error: 'Too many technicians (max 60)' }, { status: 400 });
        }

        const reports: PdfReportData[] = [];
        for (const tech of techs) reports.push(await buildReportData(tech, startDate, endDate, mode));

        const Pages = mode === 'location' ? LocationReportPages : TechReportPages;
        const element = reports.length === 1
            ? (mode === 'location'
                ? createElement(LocationReportPdf, { data: reports[0] })
                : createElement(TechReportPdf, { data: reports[0] }))
            : createElement(
                Document,
                {
                    title: `${mode === 'tech' ? 'Tech' : 'Location'} Reports — ${reports.length} technicians`,
                    author: '317 Garage Door',
                },
                ...reports.map((data) => createElement(Pages, { key: data.techName, data })),
            );

        const pdfBuffer = await renderToBuffer(element as any);

        const modeLabel = mode === 'tech' ? 'Tech' : 'Location';
        // Filename carries both contexts so a stack of PDFs is browsable.
        const filename = reports.length === 1
            ? `${modeLabel}_Report_${safeFilename(reports[0].locationName)}_${safeFilename(reports[0].techName)}_${startDate}_to_${endDate}.pdf`
            : `${modeLabel}_Reports_${reports.length}_technicians_${startDate}_to_${endDate}.pdf`;

        return new NextResponse(new Uint8Array(pdfBuffer), {
            status: 200,
            headers: {
                'Content-Type': 'application/pdf',
                // `inline` lets browsers preview the PDF in-tab; the front-end
                // forces download via the anchor `download` attribute when
                // the user explicitly clicks the button.
                'Content-Disposition': `inline; filename="${filename}"`,
                'Cache-Control': 'no-store',
            },
        });
    } catch (err) {
        console.error('GET /api/balance-report/pdf error', err);
        return NextResponse.json({ error: 'Failed to generate PDF' }, { status: 500 });
    }
}
