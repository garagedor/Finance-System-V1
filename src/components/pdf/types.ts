// Shape the PDF route hands to either template. Mirrors the row shape from
// /api/balance-report and adds report-level stats (KPIs + status pie) so the
// PDF can present the full report experience, not just the job table.

export type PdfRow = {
    id: string;
    date: string;
    address: string;
    tech: string;
    location: string;
    status: string;
    paymentMethod: string;
    paidSum: number;
    techParts: number;
    companyParts: number;
    lmParts: number;
    lmCash: number;
    lmCheck: number;
    paymentFee: number;
    /** LM Check AM↔tech deduction (10% of LM check). Tech report only; 0 in location mode. */
    lmCheckFee: number;
    totalProfit: number;
    shareAmount: number;
    techPaidCash: number;
    tipsGross: number;
    tipsFee: number;
    tipsTotal: number;
    balance: number;
    balanceWithTips: number;
    approvals: Array<{ name: string; role: string }>;
};

// Per-Closed-job aggregates that feed the table totals row and the
// "Closed Jobs" summary cards.
export type PdfTotals = {
    rowCount: number;
    paidSum: number;
    techParts: number;
    companyParts: number;
    lmParts: number;
    lmCash: number;
    lmCheck: number;
    paymentFee: number;
    lmCheckFee: number;
    totalProfit: number;
    shareAmount: number;
    techPaidCash: number;
    tipsGross: number;
    tipsFee: number;
    tipsTotal: number;
    balance: number;
    balanceWithTips: number;
};

// Report-wide stats computed across EVERY job in range (not just Closed)
// — mirror the dashboard's `totals` block + status pie.
export type PdfReportStats = {
    assignedJobs: number;       // all jobs in range
    jobProfit: number;          // Σ totalProfit across non-X-close jobs
    avgTicket: number;          // jobProfit / assignedJobs
    avgClosedJob: number;       // mean totalProfit for status='Closed' jobs
    statusStats: Array<{ key: string; count: number }>;
};

export type PdfReportData = {
    mode: 'tech' | 'location';
    subject: string;
    /** The technician this report was generated for (always present —
     *  both modes filter by tech under the hood). Displayed in the
     *  brand header so the PDF stands alone without needing the CRM. */
    techName: string;
    /** The location the technician belongs to (always present when the
     *  tech has a `location` pointer; '—' otherwise). Displayed in the
     *  brand header alongside techName so the reader sees both contexts. */
    locationName: string;
    startDate: string;
    endDate: string;
    appliedPct: number;
    rows: PdfRow[];             // Closed jobs only — feed the table
    totals: PdfTotals;          // Closed-job aggregates
    stats: PdfReportStats;      // Range-wide stats
    generatedAt: string;
    /** Data-URL of the company logo (public/lbs-logo.png) if present. */
    logoSrc?: string | null;
    /** 317 LIVE ARENA prize lines dated in the range (balance sign; separate from the job totals). */
    arenaPrizes?: { available: boolean; lines: { creditId: string; date: string; label: string; balanceEffect: number }[]; total: number };
};

type SnapshotLike = { label: string; value: number; weight?: 'normal' | 'strong'; tone?: 'pos' | 'neg' | 'auto'; sub?: boolean; badge?: string } | 'divider';
/** Extra "Quick Totals" entries for Arena prizes; none when there are no prizes (PDF unchanged). */
export function arenaPrizeSnapshotEntries(p: PdfReportData['arenaPrizes'], jobBalance: number): SnapshotLike[] {
    if (!p) return [];
    if (!p.available) return ['divider', { label: 'Arena prizes: NOT LOADED, regenerate', value: 0, badge: 'CHECK' }];
    if (p.lines.length === 0) return [];
    return [
        'divider',
        ...p.lines.map((l) => ({ label: `Arena prize ${l.date}`, value: l.balanceEffect, sub: true as const })),
        { label: 'Balance incl. Arena prizes', value: jobBalance + p.total, weight: 'strong' as const, tone: 'auto' as const },
    ];
}
