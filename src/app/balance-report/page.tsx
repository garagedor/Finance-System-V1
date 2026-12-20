'use client';

import { useEffect, useMemo, useState, useRef, type ReactNode } from 'react';
import { formatCurrency, formatDisplayDate } from '../utils/jobUtils';
import { buildReportFilename, REPORT_FILENAME_DEFAULTS } from '@/lib/report-filename-format';
import { Technician, Location } from '@/types/job';
import './styles.css';
import FiltersPanel, { FilterField } from '@/components/FiltersPanel';
import MultiSelect from '@/components/MultiSelect';
import DateRangePicker from '@/components/DateRangePicker';
import { LoadingOverlay } from '@/components/LoadingOverlay';
import EmptyState from '@/components/EmptyState';
import MultiTechReports from './MultiTechReports';
import { SummaryStrip, AlertCard } from '@/components/ui';
import { prizeRowLabels } from '@/lib/arena/prize-labels';
import { useClickOutside } from '@/hooks/useClickOutside';
import { FiBriefcase, FiTrendingUp, FiCheckCircle, FiPercent, FiChevronDown, FiDownload, FiEye, FiX } from 'react-icons/fi';
import dynamic from 'next/dynamic';
import type { TooltipProps } from 'recharts';
// recharts loads lazily (browser-only, off the balance-report initial bundle).
const StatusPieChart = dynamic(() => import('./StatusPieChart'), { ssr: false, loading: () => null });

type BalanceRow = {
  id: string;
  date: string;
  address: string;
  tech: string;
  location: string;
  status: string;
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
  totalPaidCard: number;
  totalPaidCompanyCheck: number;
  totalPaidFinance: number;
  totalPaidCompanyCash: number;
  tipsGross: number;
  tipsFee: number;
  tipsTotal: number;
  /** Net settlement (excludes tips). Positive = company owes the subject. */
  balance: number;
  /** Net settlement with tips folded in. Same as `balance` in location mode. */
  balanceWithTips: number;
  lmOwesCompany: number;
  companyOwesLm: number;
  approvals: Array<{ name: string; role: string }>;
  paymentMethod: string;
};

type StatusRow = { key: string; count: number };

type ApiResponse = {
  rows: BalanceRow[];
  totals: {
    assigned: number;
    profit: number;
    avgTicket: number;
    avgClosedJob: number;
    /** OOA jobs within `assigned` — not counted in avgTicket (owner 2026-12-20). */
    ooa?: number;
  };
  statusStats: StatusRow[];
  locationVsTech: { locationShare: number; techShare: number; diff: number };
  appliedPct: number;
  activeTechs: string[];
  /** 317 LIVE ARENA prize lines dated in the range (separate from the job rows/totals). */
  arenaPrizes?: { available: boolean; lines: { creditId: string; date: string; label: string; balanceEffect: number }[]; total: number };
};

const colorForIndex = (idx: number) => `hsl(${(idx * 137.508) % 360}deg 70% 55%)`;
const formatDateInput = (d: Date) => d.toISOString().slice(0, 10);
const defaultEndDate = formatDateInput(new Date());
const defaultStartDate = formatDateInput(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000));
type PieDatum = { name: string; value: number; percent: number; color: string };

// ─── Closed Jobs Breakdown — column visibility (display-only) ────────────────
// Hiding columns affects the rendered table rows + totals row only.
// The closedTotals reducer keeps summing every field across every closed row,
// so any visible total cell still reflects the full underlying data.
type ColKey =
  | 'date' | 'address' | 'paymethod' | 'approvals'
  | 'job-total' | 'tech-parts' | 'company-parts' | 'payment-fee' | 'lm-check-fee' | 'total-profit'
  | 'lm-parts' | 'lm-cash' | 'lm-check'
  | 'tech-payout' | 'cash'
  | 'tip-gross' | 'tip-fee' | 'tip-net'
  | 'balance' | 'balance-with-tips';

type PresetId = 'admin' | 'tech' | 'lm' | 'custom';

type ClosedTotalsShape = {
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
  balance: number;
  balanceWithTips: number;
  tipsGross: number;
  tipsFee: number;
  tipsTotal: number;
  lmOwesCompany: number;
  companyOwesLm: number;
};

type ColDef = {
  key: ColKey;
  label: string;
  renderBody: (job: BalanceRow) => ReactNode;
  renderTotal: ((t: ClosedTotalsShape) => ReactNode) | null;
};

type ColGroupId = 'meta' | 'cost' | 'lm' | 'payout' | 'tips' | 'settle';
type ColGroup = { id: ColGroupId; label: string; cssClass: string; cols: ColDef[] };

const renderApprovalsCell = (job: BalanceRow): ReactNode => {
  if (!job.approvals.length) return null;
  const names = job.approvals.map((a) => a.name).join(', ');
  const hasAdmin = job.approvals.some((a) => a.role === 'admin');
  const hasOffice = job.approvals.some((a) => a.role === 'office');
  // Approval chips name the approvers in the cell text, so colour carries no
  // information here. Admin vs Office is actor/category, not status, so the
  // three states share one neutral hue and differ only in text emphasis.
  // Mirrors .approval-text / .approval-admin / .approval-office in
  // components/EntityTable/EntityTablePage.css, which this route does not load.
  const style = hasAdmin
    ? { background: 'var(--ds-neutral-wash)', color: 'var(--ds-ink)' }
    : hasOffice
      ? { background: 'var(--ds-neutral-wash)', color: 'var(--ds-neutral-text)' }
      : { background: 'var(--ds-surface-3)', color: 'var(--ds-ink-2)' };
  return (
    <span title={names} style={{ ...style, padding: '2px 6px', borderRadius: '8px', fontSize: '12px', fontWeight: 500, whiteSpace: 'nowrap', display: 'inline-block' }}>
      {names}
    </span>
  );
};

const COLUMN_GROUPS: ColGroup[] = [
  {
    id: 'meta', label: 'Job Info', cssClass: 'bp-group-meta',
    cols: [
      { key: 'date',      label: 'Date',       renderBody: (j) => <td key="date">{formatDisplayDate(j.date)}</td>,                                  renderTotal: null },
      { key: 'address',   label: 'Address',    renderBody: (j) => <td key="address" className="truncate" title={j.address}>{j.address || '-'}</td>, renderTotal: null },
      { key: 'paymethod', label: 'Pay Method', renderBody: (j) => <td key="paymethod">{j.paymentMethod}</td>,                                       renderTotal: null },
      { key: 'approvals', label: 'Approvals',  renderBody: (j) => <td key="approvals">{renderApprovalsCell(j)}</td>,                                renderTotal: null },
    ],
  },
  {
    id: 'cost', label: 'Costs & Profit', cssClass: 'bp-group-cost',
    cols: [
      { key: 'job-total',     label: 'Job Total',     renderBody: (j) => <td key="job-total">{formatCurrency(j.paidSum)}</td>,         renderTotal: (t) => <td key="job-total">{formatCurrency(t.paidSum)}</td> },
      { key: 'tech-parts',    label: 'Tech Parts',    renderBody: (j) => <td key="tech-parts">{formatCurrency(j.techParts)}</td>,      renderTotal: (t) => <td key="tech-parts">{formatCurrency(t.techParts)}</td> },
      { key: 'company-parts', label: 'Company Parts', renderBody: (j) => <td key="company-parts">{formatCurrency(j.companyParts)}</td>, renderTotal: (t) => <td key="company-parts">{formatCurrency(t.companyParts)}</td> },
      { key: 'lm-parts',      label: 'LM Parts',      renderBody: (j) => <td key="lm-parts">{formatCurrency(j.lmParts)}</td>,          renderTotal: (t) => <td key="lm-parts">{formatCurrency(t.lmParts)}</td> },
      { key: 'payment-fee',   label: 'Payment Fee',   renderBody: (j) => <td key="payment-fee">{formatCurrency(j.paymentFee)}</td>,    renderTotal: (t) => <td key="payment-fee">{formatCurrency(t.paymentFee)}</td> },
      // Tech report only (hidden in location mode via isColAllowed). 10% of the
      // LM check the AM deducts from the tech's payout and keeps.
      { key: 'lm-check-fee',  label: 'LM Check Fee',  renderBody: (j) => <td key="lm-check-fee" title="10% of the LM check — deducted from what the AM owes the tech">{formatCurrency(j.lmCheckFee)}</td>, renderTotal: (t) => <td key="lm-check-fee">{formatCurrency(t.lmCheckFee)}</td> },
      { key: 'total-profit',  label: 'Total Profit',  renderBody: (j) => <td key="total-profit">{formatCurrency(j.totalProfit)}</td>,  renderTotal: (t) => <td key="total-profit">{formatCurrency(t.totalProfit)}</td> },
    ],
  },
  {
    id: 'lm', label: 'LM', cssClass: 'bp-group-meta',
    cols: [
      { key: 'lm-cash',  label: 'Paid LM Cash',  renderBody: (j) => <td key="lm-cash">{formatCurrency(j.lmCash)}</td>,   renderTotal: (t) => <td key="lm-cash">{formatCurrency(t.lmCash)}</td> },
      { key: 'lm-check', label: 'Paid LM Check', renderBody: (j) => <td key="lm-check">{formatCurrency(j.lmCheck)}</td>, renderTotal: (t) => <td key="lm-check">{formatCurrency(t.lmCheck)}</td> },
    ],
  },
  {
    id: 'payout', label: 'Tech Payout', cssClass: 'bp-group-payout',
    cols: [
      { key: 'tech-payout', label: 'Tech Payout', renderBody: (j) => <td key="tech-payout">{formatCurrency(j.shareAmount)}</td>, renderTotal: (t) => <td key="tech-payout">{formatCurrency(t.shareAmount)}</td> },
      { key: 'cash',        label: 'Cash',        renderBody: (j) => <td key="cash">{formatCurrency(j.techPaidCash)}</td>,       renderTotal: (t) => <td key="cash">{formatCurrency(t.techPaidCash)}</td> },
    ],
  },
  {
    // Tips section (added 2026-06-08).
    //   Tip      = gross tip collected from the customer, all kinds.
    //   Fee      = processor fee on the tip only — card 5% / finance 10% /
    //              companyCheck 10% / cash 0% / LM check 0%.
    //   Net Tip  = Tip − Fee. This is what Balance + Tips folds in.
    // Tips belong 100% to the technician; they do NOT affect Tech Payout,
    // Balance, settlement, or any company-liability number.
    id: 'tips', label: 'Tips', cssClass: 'bp-group-meta',
    cols: [
      { key: 'tip-gross', label: 'Tip',     renderBody: (j) => <td key="tip-gross">{formatCurrency(j.tipsGross)}</td>, renderTotal: (t) => <td key="tip-gross">{formatCurrency(t.tipsGross)}</td> },
      { key: 'tip-fee',   label: 'Fee',     renderBody: (j) => <td key="tip-fee">{formatCurrency(j.tipsFee)}</td>,     renderTotal: (t) => <td key="tip-fee">{formatCurrency(t.tipsFee)}</td> },
      { key: 'tip-net',   label: 'Net Tip', renderBody: (j) => <td key="tip-net">{formatCurrency(j.tipsTotal)}</td>,   renderTotal: (t) => <td key="tip-net">{formatCurrency(t.tipsTotal)}</td> },
    ],
  },
  {
    // Simplified Settlements (locked 2026-06-07): only Balance and Balance +
    // Tips. The directional Co.↔Tech / LM→Co. / Co.→LM / Tips columns were
    // removed — they made the report harder to read. Underlying calculations
    // still run in the API; just not surfaced as separate table columns.
    //
    // Sign convention (matches the API):
    //   positive (green) → company owes the subject (tech / LM)
    //   negative (red)   → subject owes the company
    id: 'settle', label: 'Balance', cssClass: 'bp-group-balance',
    cols: [
      {
        key: 'balance', label: 'Balance',
        renderBody: (j) => <td key="balance" style={{ fontWeight: j.balance !== 0 ? 600 : undefined }}>{formatCurrency(j.balance)}</td>,
        renderTotal: (t) => <td key="balance">{formatCurrency(t.balance)}</td>,
      },
      {
        key: 'balance-with-tips', label: 'Balance + Tips',
        renderBody: (j) => (
          <td key="balance-with-tips"
              title={`Includes Net Tip of ${formatCurrency(j.tipsTotal)} owed to the technician`}
              style={{ fontWeight: j.balanceWithTips !== 0 ? 600 : undefined }}>
            {formatCurrency(j.balanceWithTips)}
          </td>
        ),
        renderTotal: (t) => (
          <td key="balance-with-tips"
              title={`Includes Net Tips of ${formatCurrency(t.tipsTotal)} owed to the technician`}>
            {formatCurrency(t.balanceWithTips)}
          </td>
        ),
      },
    ],
  },
];

const ALL_COL_KEYS: ColKey[] = COLUMN_GROUPS.flatMap((g) => g.cols.map((c) => c.key));

const PRESET_VISIBLE: Record<Exclude<PresetId, 'custom'>, ColKey[]> = {
  admin: ALL_COL_KEYS,
  tech:  ['date', 'address', 'paymethod', 'job-total', 'tech-parts', 'lm-parts', 'lm-check-fee', 'tech-payout', 'cash', 'tip-gross', 'tip-fee', 'tip-net', 'balance', 'balance-with-tips'],
  lm:    ['date', 'address', 'job-total', 'lm-parts', 'lm-cash', 'lm-check', 'tip-gross', 'tip-net', 'balance'],
};

const PRESET_LABELS: Record<PresetId, string> = {
  admin:  'Full Admin View',
  tech:   'Technician View',
  lm:     'LM View',
  custom: 'Custom',
};

const PRESET_TAB_LABELS: Record<PresetId, string> = {
  admin:  'Admin',
  tech:   'Tech',
  lm:     'LM',
  custom: 'Custom',
};

const COLUMNS_STORAGE_KEY = 'balance-report-column-preset-v2';

const visibilityFromPreset = (id: Exclude<PresetId, 'custom'>): Record<ColKey, boolean> => {
  const visibleSet = new Set(PRESET_VISIBLE[id]);
  return Object.fromEntries(ALL_COL_KEYS.map((k) => [k, visibleSet.has(k)])) as Record<ColKey, boolean>;
};

const matchesPreset = (vis: Record<ColKey, boolean>, id: Exclude<PresetId, 'custom'>): boolean => {
  const target = visibilityFromPreset(id);
  return ALL_COL_KEYS.every((k) => target[k] === vis[k]);
};

const detectPreset = (vis: Record<ColKey, boolean>): PresetId => {
  return (['admin', 'tech', 'lm'] as const).find((p) => matchesPreset(vis, p)) ?? 'custom';
};

// ─── KPI strip — visibility (display-only) ──────────────────────────────────
// Reuses PresetId + tab styles from the column-visibility system.
// Independent state, independent localStorage key. Calculations untouched.
type KpiKey = 'assignedJobs' | 'avgTicket' | 'jobProfit' | 'avgClosedJob';

const KPI_DEFS: { key: KpiKey; label: string }[] = [
  { key: 'assignedJobs',  label: 'Assigned Jobs' },
  { key: 'avgTicket',     label: 'Avg Ticket' },
  { key: 'jobProfit',     label: 'Job Profit' },
  { key: 'avgClosedJob',  label: 'Avg Closed Job' },
];
const ALL_KPI_KEYS: KpiKey[] = KPI_DEFS.map((d) => d.key);

const KPI_PRESET_VISIBLE: Record<Exclude<PresetId, 'custom'>, KpiKey[]> = {
  admin: ALL_KPI_KEYS,
  tech:  ['assignedJobs', 'avgTicket', 'avgClosedJob'],
  lm:    ['assignedJobs', 'avgClosedJob'],
};

const KPI_STORAGE_KEY = 'balance-report-kpi-preset-v2';

const kpiVisibilityFromPreset = (id: Exclude<PresetId, 'custom'>): Record<KpiKey, boolean> => {
  const visibleSet = new Set(KPI_PRESET_VISIBLE[id]);
  return Object.fromEntries(ALL_KPI_KEYS.map((k) => [k, visibleSet.has(k)])) as Record<KpiKey, boolean>;
};

const matchesKpiPreset = (vis: Record<KpiKey, boolean>, id: Exclude<PresetId, 'custom'>): boolean => {
  const target = kpiVisibilityFromPreset(id);
  return ALL_KPI_KEYS.every((k) => target[k] === vis[k]);
};

const detectKpiPreset = (vis: Record<KpiKey, boolean>): PresetId =>
  (['admin', 'tech', 'lm'] as const).find((p) => matchesKpiPreset(vis, p)) ?? 'custom';

export default function BalanceReportPage() {
  const [rows, setRows] = useState<BalanceRow[]>([]);
  const [arenaPrizes, setArenaPrizes] = useState<NonNullable<ApiResponse['arenaPrizes']>>({ available: true, lines: [], total: 0 });
  const [lookups, setLookups] = useState<{ techs: Technician[]; locations: Location[] }>({
    techs: [],
    locations: [],
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startDate, setStartDate] = useState(defaultStartDate);
  const [endDate, setEndDate] = useState(defaultEndDate);
  const [techFilter, setTechFilter] = useState('');
  // Several technicians can be picked; techFilter / appliedTech stay the
  // first one so the single-tech report below works exactly as before.
  const [techFilters, setTechFilters] = useState<string[]>([]);
  const [appliedTechs, setAppliedTechs] = useState<string[]>([]);
  const [appliedStart, setAppliedStart] = useState(defaultStartDate);
  const [appliedEnd, setAppliedEnd] = useState(defaultEndDate);
  const [appliedTech, setAppliedTech] = useState('');
  const [mode, setMode] = useState<'tech' | 'location'>('tech');
  const [filtersDirty, setFiltersDirty] = useState(false);
  const [totals, setTotals] = useState<ApiResponse['totals']>({
    assigned: 0,
    profit: 0,
    avgTicket: 0,
    avgClosedJob: 0,
  });
  const [statusStats, setStatusStats] = useState<StatusRow[]>([]);
  const [locationVsTech, setLocationVsTech] = useState<ApiResponse['locationVsTech']>({
    locationShare: 0,
    techShare: 0,
    diff: 0,
  });
  const [appliedPct, setAppliedPct] = useState(0);
  const [activeTechs, setActiveTechs] = useState<string[]>([]);
  const lastFetchRef = useRef<string | null>(null);

  // Closed Jobs Breakdown — column visibility state (display-only)
  const [columnsPreset, setColumnsPreset] = useState<PresetId>('admin');
  const [columnsVisibility, setColumnsVisibility] = useState<Record<ColKey, boolean>>(() => visibilityFromPreset('admin'));
  const [columnsOpen, setColumnsOpen] = useState(false);
  const columnsMenuRef = useRef<HTMLDivElement>(null);
  useClickOutside(columnsMenuRef, () => setColumnsOpen(false));

  // Load persisted preset/visibility on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(COLUMNS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { preset?: PresetId; visibility?: Partial<Record<ColKey, boolean>> };
      if (parsed.preset && parsed.preset !== 'custom' && PRESET_VISIBLE[parsed.preset as Exclude<PresetId, 'custom'>]) {
        const vis = visibilityFromPreset(parsed.preset as Exclude<PresetId, 'custom'>);
        setColumnsPreset(parsed.preset);
        setColumnsVisibility(vis);
        return;
      }
      if (parsed.visibility) {
        const merged = { ...visibilityFromPreset('admin'), ...parsed.visibility } as Record<ColKey, boolean>;
        setColumnsVisibility(merged);
        setColumnsPreset(detectPreset(merged));
      }
    } catch (err) {
      console.error('Failed to load column preset', err);
    }
  }, []);

  // Persist preset/visibility on change
  useEffect(() => {
    try {
      localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify({ preset: columnsPreset, visibility: columnsVisibility }));
    } catch (err) {
      console.error('Failed to persist column preset', err);
    }
  }, [columnsPreset, columnsVisibility]);

  // Both Balance and Balance + Tips columns are shown in every mode.
  // In Location mode, Balance + Tips is INFORMATIONAL ONLY — it does not
  // affect any LM settlement, payout, or company-liability calculation
  // (clarified 2026-06-08). It's surfaced so the AM can see the full
  // picture of total tech earnings + job economics for the period.
  // The LM Check Fee (AM↔tech deduction) is a tech-report-only concept — it
  // must never appear on the Location report (owner rule 2026-09-08).
  const isColAllowed = (key: ColKey) => key === 'lm-check-fee' ? mode === 'tech' : true;
  const visibleByGroup = useMemo(
    () => COLUMN_GROUPS.map((g) => ({ ...g, visibleCount: g.cols.filter((c) => columnsVisibility[c.key] && isColAllowed(c.key)).length })),
    [columnsVisibility, mode]
  );
  const visibleCols = useMemo(
    () => COLUMN_GROUPS.flatMap((g) => g.cols.filter((c) => columnsVisibility[c.key] && isColAllowed(c.key))),
    [columnsVisibility, mode]
  );
  const totalVisibleCount = visibleCols.length;

  const selectColumnsPreset = (id: Exclude<PresetId, 'custom'>) => {
    setColumnsPreset(id);
    setColumnsVisibility(visibilityFromPreset(id));
  };
  const toggleColumn = (key: ColKey) => {
    setColumnsVisibility((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      setColumnsPreset(detectPreset(next));
      return next;
    });
  };
  const showAllInGroup = (groupId: ColGroupId) => {
    setColumnsVisibility((prev) => {
      const next = { ...prev };
      const grp = COLUMN_GROUPS.find((g) => g.id === groupId);
      if (grp) grp.cols.forEach((c) => { next[c.key] = true; });
      setColumnsPreset(detectPreset(next));
      return next;
    });
  };
  const resetToFullAdmin = () => selectColumnsPreset('admin');

  // KPI strip — visibility state (display-only)
  const [kpiPreset, setKpiPreset] = useState<PresetId>('admin');
  const [kpiVisibility, setKpiVisibility] = useState<Record<KpiKey, boolean>>(() => kpiVisibilityFromPreset('admin'));
  const [kpiOpen, setKpiOpen] = useState(false);
  const kpiMenuRef = useRef<HTMLDivElement>(null);
  useClickOutside(kpiMenuRef, () => setKpiOpen(false));

  useEffect(() => {
    try {
      const raw = localStorage.getItem(KPI_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { preset?: PresetId; visibility?: Partial<Record<KpiKey, boolean>> };
      if (parsed.preset && parsed.preset !== 'custom' && KPI_PRESET_VISIBLE[parsed.preset as Exclude<PresetId, 'custom'>]) {
        setKpiPreset(parsed.preset);
        setKpiVisibility(kpiVisibilityFromPreset(parsed.preset as Exclude<PresetId, 'custom'>));
        return;
      }
      if (parsed.visibility) {
        const merged = { ...kpiVisibilityFromPreset('admin'), ...parsed.visibility } as Record<KpiKey, boolean>;
        setKpiVisibility(merged);
        setKpiPreset(detectKpiPreset(merged));
      }
    } catch (err) {
      console.error('Failed to load KPI preset', err);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(KPI_STORAGE_KEY, JSON.stringify({ preset: kpiPreset, visibility: kpiVisibility }));
    } catch (err) {
      console.error('Failed to persist KPI preset', err);
    }
  }, [kpiPreset, kpiVisibility]);

  const visibleKpiCount = useMemo(() => ALL_KPI_KEYS.filter((k) => kpiVisibility[k]).length, [kpiVisibility]);

  const selectKpiPreset = (id: Exclude<PresetId, 'custom'>) => {
    setKpiPreset(id);
    setKpiVisibility(kpiVisibilityFromPreset(id));
  };
  const toggleKpi = (key: KpiKey) => {
    setKpiVisibility((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      setKpiPreset(detectKpiPreset(next));
      return next;
    });
  };
  const resetKpiToAdmin = () => selectKpiPreset('admin');

  useEffect(() => {
    // Restore from sessionStorage on mount
    const saved = sessionStorage.getItem('balance-report-filters');
    if (saved) {
      try {
        const { start, end, tech, techs, mode: savedMode } = JSON.parse(saved);
        if (start) {
          setStartDate(start);
          setAppliedStart(start);
        }
        if (end) {
          setEndDate(end);
          setAppliedEnd(end);
        }
        const savedTechs: string[] = Array.isArray(techs) && techs.length ? techs : tech ? [tech] : [];
        if (savedTechs.length) {
          setTechFilter(savedTechs[0]);
          setAppliedTech(savedTechs[0]);
          setTechFilters(savedTechs);
          setAppliedTechs(savedTechs);
        }
        if (savedMode) {
          setMode(savedMode);
        }
      } catch (e) {
        console.error('Failed to parse saved filters', e);
      }
    }

    const fetchList = async (url: string) => {
      try {
        const res = await fetch(`${url}?page=1&pageSize=500`);
        if (!res.ok) throw new Error('Failed to load');
        const json = await res.json();
        if (Array.isArray(json?.rows)) return json.rows;
        if (Array.isArray(json)) return json;
        return [];
      } catch (err) {
        console.error(`Failed to load ${url}`, err);
        return [];
      }
    };

    const fetchLookups = async () => {
      const [techs, locations] = await Promise.all([
        fetchList('/api/techs'),
        fetchList('/api/locations'),
      ]);
      setLookups({ techs, locations });

      // Only set default if nothing was restored from sessionStorage
      const saved = sessionStorage.getItem('balance-report-filters');
      if (!saved && !appliedTech && techs.length) {
        const firstTech = techs[0]?._id ?? '';
        setTechFilter(firstTech);
        setAppliedTech(firstTech);
        setTechFilters(firstTech ? [firstTech] : []);
        setAppliedTechs(firstTech ? [firstTech] : []);
      }
    };
    fetchLookups();
  }, []); // Run only once on mount

  const fetchReport = async (params: { start: string; end: string; tech: string; mode: 'tech' | 'location' }) => {
    const search = new URLSearchParams();
    search.set('startDate', params.start);
    search.set('endDate', params.end);
    if (params.tech) search.set('tech', params.tech);
    search.set('mode', params.mode);
    const fetchKey = search.toString();

    // Deduplicate
    if (lastFetchRef.current === fetchKey) return;
    lastFetchRef.current = fetchKey;

    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/balance-report?${fetchKey}`);
      if (!res.ok) throw new Error('Failed to load balance report');
      const data = (await res.json()) as ApiResponse;
      setRows(data.rows || []);
      setTotals(data.totals || { assigned: 0, profit: 0, avgTicket: 0, avgClosedJob: 0 });
      setStatusStats(data.statusStats || []);
      setLocationVsTech(data.locationVsTech || { locationShare: 0, techShare: 0, diff: 0 });
      setAppliedPct(data.appliedPct || 0);
      setActiveTechs(data.activeTechs || []);
      setArenaPrizes(data.arenaPrizes ?? { available: true, lines: [], total: 0 });
      setFiltersDirty(false);
    } catch (err) {
      console.error('Failed to load balance report', err);
      setError('Failed to load balance report');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Don't fetch until we have a tech selected (prevents initial fetch with empty tech)
    if (!appliedTech) return;

    fetchReport({ start: appliedStart, end: appliedEnd, tech: appliedTech, mode });
  }, [appliedStart, appliedEnd, appliedTech, mode]);

  const statusTotal = useMemo(() => statusStats.reduce((sum, s) => sum + s.count, 0), [statusStats]);
  const closedRows = useMemo(
    () => rows.filter((r) => (r.status || '').toLowerCase() === 'closed'),
    [rows]
  );
  const closedTotals = useMemo(
    () =>
      closedRows.reduce(
        (acc, r) => {
          acc.paidSum += r.paidSum || 0;
          acc.techParts += r.techParts || 0;
          acc.companyParts += r.companyParts || 0;
          acc.lmParts += r.lmParts || 0;
          acc.lmCash += r.lmCash || 0;
          acc.lmCheck += r.lmCheck || 0;
          acc.paymentFee += r.paymentFee || 0;
          acc.lmCheckFee += r.lmCheckFee || 0;
          acc.totalProfit += r.totalProfit || 0;
          acc.shareAmount += r.shareAmount || 0;
          acc.techPaidCash += r.techPaidCash || 0;
          acc.balance += r.balance || 0;
          acc.balanceWithTips += r.balanceWithTips || 0;
          acc.tipsGross += r.tipsGross || 0;
          acc.tipsFee += r.tipsFee || 0;
          acc.tipsTotal += r.tipsTotal || 0;
          acc.lmOwesCompany += r.lmOwesCompany || 0;
          acc.companyOwesLm += r.companyOwesLm || 0;
          return acc;
        },
        {
          paidSum: 0,
          techParts: 0,
          companyParts: 0,
          lmParts: 0,
          lmCash: 0,
          lmCheck: 0,
          paymentFee: 0,
          lmCheckFee: 0,
          totalProfit: 0,
          shareAmount: 0,
          techPaidCash: 0,
          balance: 0,
          balanceWithTips: 0,
          tipsGross: 0,
          tipsFee: 0,
          tipsTotal: 0,
          lmOwesCompany: 0,
          companyOwesLm: 0,
        }
      ),
    [closedRows]
  );

  /* 317 LIVE ARENA prizes as their own lines (owner 2026-12-01): a row in the jobs
     table (no job amounts, the prize in the Balance columns), included in the
     Balance totals and Quick Totals. Job counts, profit and payouts are unchanged. */
  const prizeRows = useMemo<BalanceRow[]>(
    () => arenaPrizes.lines.map((l) => ({
      id: `arena-prize-${l.creditId}`, date: l.date, address: prizeRowLabels(l.label)[0], tech: '', location: '', status: 'Arena prize',
      paidSum: 0, techParts: 0, companyParts: 0, lmParts: 0, lmCash: 0, lmCheck: 0, paymentFee: 0, lmCheckFee: 0,
      totalProfit: 0, shareAmount: 0, techPaidCash: 0, totalPaidCard: 0, totalPaidCompanyCheck: 0, totalPaidFinance: 0,
      totalPaidCompanyCash: 0, tipsGross: 0, tipsFee: 0, tipsTotal: 0,
      balance: l.balanceEffect, balanceWithTips: l.balanceEffect, lmOwesCompany: 0, companyOwesLm: 0,
      approvals: [], paymentMethod: prizeRowLabels(l.label)[1],
    })),
    [arenaPrizes],
  );
  const tableRows = useMemo(
    () => [...closedRows, ...prizeRows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
    [closedRows, prizeRows],
  );
  const reportTotals = useMemo(
    () => ({ ...closedTotals, balance: closedTotals.balance + arenaPrizes.total, balanceWithTips: closedTotals.balanceWithTips + arenaPrizes.total }),
    [closedTotals, arenaPrizes],
  );

  /* Design 360 S3 — exceptions surfaced above the detail. Counts only; it
     reads `closedRows`, which is already computed, and changes nothing. */
  const lossMakingJobs = useMemo(
    () => closedRows.filter((r) => (r.totalProfit ?? 0) < 0).length,
    [closedRows]
  );

  const statusPieData = useMemo<PieDatum[]>(
    () =>
      statusStats.map((s, idx) => {
        const value = s.count;
        const percent = statusTotal ? Math.round((value / statusTotal) * 1000) / 10 : 0;
        return { name: s.key || 'Unknown', value, percent, color: colorForIndex(idx) };
      }),
    [statusStats, statusTotal]
  );

  type PieTooltipProps = TooltipProps<number, string> & { payload?: Array<{ payload: PieDatum }> };

  const PieTooltip = ({ active, payload }: PieTooltipProps) => {
    if (!active || !payload?.length) return null;
    const data = payload[0].payload as PieDatum;
    return (
      <div className="pie-tooltip">
        <div className="pie-tooltip__title">{data.name}</div>
        <div className="pie-tooltip__row">
          <span>Jobs</span>
          <strong>{data.value}</strong>
        </div>
        <div className="pie-tooltip__row">
          <span>Percent</span>
          <strong>{data.percent}%</strong>
        </div>
      </div>
    );
  };

  const applyFilters = () => {
    setAppliedStart(startDate);
    setAppliedEnd(endDate);
    setAppliedTech(techFilter);
    setAppliedTechs(techFilters);
    setFiltersDirty(false);

    // Force fetch for refresh icon (case where nothing changed)
    lastFetchRef.current = null;
    fetchReport({ start: startDate, end: endDate, tech: techFilter, mode });

    // Persist to sessionStorage
    sessionStorage.setItem('balance-report-filters', JSON.stringify({
      start: startDate,
      end: endDate,
      tech: techFilter,
      techs: techFilters,
      mode
    }));
  };

  // The technician this report is filtered by — same value regardless of
  // mode (every report needs a tech to scope the data).
  const techNameForHeader = appliedTech || '';
  // The location the technician belongs to. Resolved through the tech's
  // `location` pointer so both Tech and Location reports show it.
  const locationNameForHeader =
    lookups.techs.find((t) => t._id === appliedTech)?.location || '';
  // Title still defers to the report mode so the report's primary subject
  // reads first; the OTHER context is exposed as a chip below.
  const titleSubject = mode === 'tech' ? techNameForHeader : locationNameForHeader;
  const isMulti = appliedTechs.length > 1;
  const locationOfTech = (tech: string) => lookups.techs.find((t) => t._id === tech)?.location || '';
  // Open one technician's full report from the multi view.
  const openSingleTech = (tech: string) => {
    setTechFilter(tech);
    setTechFilters([tech]);
    setAppliedTech(tech);
    setAppliedTechs([tech]);
    setFiltersDirty(false);
    sessionStorage.setItem('balance-report-filters', JSON.stringify({
      start: appliedStart, end: appliedEnd, tech, techs: [tech], mode,
    }));
  };

  const [pdfLoading, setPdfLoading] = useState(false);
  // Editable download-filename pattern (managed in Portal → Settings). Falls
  // back to the default if the fetch fails so a download is never blocked.
  const [filenamePattern, setFilenamePattern] = useState<string>(REPORT_FILENAME_DEFAULTS.balance);
  useEffect(() => {
    let alive = true;
    fetch('/api/portal/settings/report-filenames')
      .then((r) => r.json())
      .then((j) => { if (alive && j?.patterns?.balance) setFilenamePattern(j.patterns.balance); })
      .catch(() => { /* keep default */ });
    return () => { alive = false; };
  }, []);
  // Preview-modal state. `pdfPreviewUrl` is a blob URL; while it's set
  // the modal is open. We revoke it on close so the in-memory blob is
  // freed (~one PDF can be several hundred KB).
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);

  const pdfFilename = () => isMulti
    ? `${mode === 'tech' ? 'Tech' : 'Location'}_Reports_${appliedTechs.length}_technicians_${appliedStart}_to_${appliedEnd}.pdf`
    : buildReportFilename(filenamePattern, {
      mode: mode === 'tech' ? 'Tech' : 'Location',
      subject: titleSubject,
      tech: techNameForHeader,
      location: locationNameForHeader,
      start: appliedStart,
      end: appliedEnd,
      today: new Date().toISOString().slice(0, 10),
    });

  // Shared blob fetcher — used by both Download and Preview so the network
  // round-trip / error handling lives in one place. Returns a Blob or null
  // on failure (caller already showed the spinner).
  const fetchPdfBlob = async (): Promise<Blob | null> => {
    if (typeof window === 'undefined' || !appliedTech) return null;
    const params = new URLSearchParams({
      startDate: appliedStart,
      endDate: appliedEnd,
      mode,
    });
    // Several technicians → one PDF with each technician's report in turn.
    for (const t of isMulti ? appliedTechs : [appliedTech]) params.append('tech', t);
    const res = await fetch(`/api/balance-report/pdf?${params.toString()}`);
    if (!res.ok) throw new Error(`PDF request failed: ${res.status}`);
    return await res.blob();
  };

  // Server-side PDF download — hits /api/balance-report/pdf which renders
  // a dedicated landscape A4 template (react-pdf) from the same data the
  // dashboard uses. The flow is layout-independent and always includes
  // every row + every column (the prior window.print() approach cropped
  // off-screen columns on mobile and wide tables on desktop).
  const handleDownloadPdf = async () => {
    try {
      setPdfLoading(true);
      const blob = await fetchPdfBlob();
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = pdfFilename();
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Free the blob after the browser starts downloading.
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.error('Failed to download PDF', err);
    } finally {
      setPdfLoading(false);
    }
  };

  // Preview — fetch the PDF blob and open it in an in-page modal with an
  // <iframe>. User can scroll through pages and then download from the
  // modal's Download button (which reuses the SAME blob, no second fetch).
  const handlePreviewPdf = async () => {
    try {
      setPdfLoading(true);
      const blob = await fetchPdfBlob();
      if (!blob) return;
      // If a previous preview URL is still around, revoke it before
      // replacing — otherwise we leak the underlying blob.
      if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
      setPdfPreviewUrl(URL.createObjectURL(blob));
    } catch (err) {
      console.error('Failed to preview PDF', err);
    } finally {
      setPdfLoading(false);
    }
  };

  const closePdfPreview = () => {
    if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    setPdfPreviewUrl(null);
  };

  // Triggered from inside the modal — re-use the already-loaded preview
  // blob URL to download (no extra request).
  const handleDownloadFromPreview = () => {
    if (!pdfPreviewUrl) return;
    const a = document.createElement('a');
    a.href = pdfPreviewUrl;
    a.download = pdfFilename();
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // Esc closes the preview — matches the column / KPI popovers' UX.
  useEffect(() => {
    if (!pdfPreviewUrl) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePdfPreview(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pdfPreviewUrl]);

  // Free any lingering preview blob on unmount.
  useEffect(() => () => { if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl); }, [pdfPreviewUrl]);

  // Display-only date formatter
  const fmtDateChip = (s: string) =>
    s ? new Date(s + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—';

  return (
    <main className="balance-page">
      {loading && closedRows.length > 0 && <div className="top-progress" />}

      <div className="content">

        {/* ── Page Header ── */}
        <header className="bp-header animate-fade-up">
          <div className="bp-header-left">
            <p className="bp-kicker">{mode === 'tech' ? 'Tech Report' : 'Location Report'}</p>
            <h1 className="bp-title">{isMulti ? `${appliedTechs.length} technicians` : (titleSubject || '—')}</h1>
            {/* Always surface BOTH Location and Technician chips. The
                report is filtered by a single tech, so the reader needs
                to see whose numbers they're looking at and which
                location the tech belongs to — same for either mode. */}
            <div className="bp-meta">
              {isMulti ? (
                <span className="bp-meta-chip">
                  <span className="bp-meta-chip-label">Technicians</span>
                  <strong>{appliedTechs.join(', ')}</strong>
                </span>
              ) : (<>
                <span className="bp-meta-chip">
                  <span className="bp-meta-chip-label">Location</span>
                  <strong>{locationNameForHeader || '—'}</strong>
                </span>
                <span className="bp-meta-chip">
                  <span className="bp-meta-chip-label">Technician</span>
                  <strong>{techNameForHeader || '—'}</strong>
                </span>
              </>)}
              <span className="bp-meta-chip">
                <span className="bp-meta-chip-label">Range</span>
                <strong>{fmtDateChip(appliedStart)} → {fmtDateChip(appliedEnd)}</strong>
              </span>
              {!isMulti && (
                <span className="bp-meta-chip">
                  <span className="bp-meta-chip-label">Applied</span>
                  <strong>{appliedPct}%</strong>
                </span>
              )}
            </div>
          </div>
          <div className="bp-header-right no-print" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="bp-pdf-btn"
              onClick={handlePreviewPdf}
              disabled={loading || pdfLoading || (!isMulti && tableRows.length === 0) || !appliedTech}
              title="Preview the official PDF in a modal before downloading"
              style={{ background: 'var(--ds-surface-2)', color: 'var(--ds-ink-2)', borderColor: 'var(--ds-line-strong)' }}
            >
              <FiEye size={14} />
              {pdfLoading && !pdfPreviewUrl ? 'Loading…' : 'Preview PDF'}
            </button>
            <button
              type="button"
              className="bp-pdf-btn"
              onClick={handleDownloadPdf}
              disabled={loading || pdfLoading || (!isMulti && tableRows.length === 0) || !appliedTech}
              title="Download the official PDF report (rendered server-side; includes every row and column)"
            >
              <FiDownload size={14} />
              {pdfLoading ? 'Generating…' : 'Download PDF'}
            </button>
            <div className="bp-rows-badge">
              <span className="bp-rows-dot" />
              <strong className="bp-rows-num">{isMulti ? appliedTechs.length : closedRows.length}</strong>
              <span className="bp-rows-label">{isMulti ? 'Technicians' : 'Closed Jobs'}</span>
            </div>
          </div>
        </header>

        {/* ── Position (Design 360 S3) ──────────────────────────────────────
            The answer, first. Every figure below is read from `closedTotals`
            and `closedRows`, which this page already computed — no new query,
            no new calculation, no change to how any number is derived. What
            changed is only WHERE the balance appears: it used to sit inside
            the snapshot list beside the pie chart, below the KPI strip. */}
        {!isMulti && tableRows.length > 0 && (
          <section className="bp-position no-print">
            <SummaryStrip
              items={[
                {
                  label: mode === 'tech' ? 'Balance owed to technician' : 'Balance for this location',
                  value: formatCurrency(reportTotals.balanceWithTips),
                  tone: reportTotals.balanceWithTips > 0 ? 'pos'
                      : reportTotals.balanceWithTips < 0 ? 'neg' : 'muted',
                  sub: [closedTotals.tipsTotal ? `includes ${formatCurrency(closedTotals.tipsTotal)} net tips` : 'balance excluding tips',
                        arenaPrizes.lines.length ? `incl. Arena prize ${formatCurrency(arenaPrizes.total)}` : ''].filter(Boolean).join(' · '),
                },
                { label: 'Closed jobs', value: String(closedRows.length) },
                { label: 'Collected', value: formatCurrency(closedTotals.paidSum) },
                {
                  label: 'Job profit',
                  value: formatCurrency(closedTotals.totalProfit),
                  tone: closedTotals.totalProfit < 0 ? 'neg' : undefined,
                },
              ]}
            />

            {/* Exceptions, surfaced above the detail rather than found in it. */}
            {lossMakingJobs > 0 && (
              <AlertCard
                tone="warn"
                title={`${lossMakingJobs} job${lossMakingJobs === 1 ? '' : 's'} closed at a loss`}
                description="These reduce the balance. They are in the table below, sorted where you left it."
              />
            )}
          </section>
        )}

        {/* 317 LIVE ARENA prizes are lines in the table below; warn if they could not be loaded. */}
        {!isMulti && !arenaPrizes.available && (
          <section className="bp-position" data-testid="arena-prize-lines" style={{ marginTop: 8 }}>
            <AlertCard tone="warn" title="317 LIVE ARENA prizes could not be loaded"
              description="Prize lines for this period may be missing. Reload in a minute before settling this report." />
          </section>
        )}

        {/* ── Horizontal Filters ── */}
        <FiltersPanel
          direction="horizontal"
          loading={loading}
          filtersDirty={filtersDirty}
          onApply={applyFilters}
          error={error}
        >
          <FilterField label="Mode">
            <select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value as 'tech' | 'location');
                setFiltersDirty(true);
              }}
            >
              <option value="tech">Tech Report</option>
              <option value="location">Location Report</option>
            </select>
          </FilterField>
          <FilterField label="Dates">
            <DateRangePicker
              startDate={startDate}
              endDate={endDate}
              onChange={(start, end) => {
                setStartDate(start);
                setEndDate(end);
                setFiltersDirty(true);
              }}
            />
          </FilterField>
          <FilterField label="Tech">
            <MultiSelect
              options={lookups.techs
                .filter((t) => activeTechs.includes(t._id) || techFilters.includes(t._id))
                .map((t) => t._id)}
              selected={techFilters}
              onChange={(vals) => {
                setTechFilters(vals);
                setTechFilter(vals[0] ?? '');
                setFiltersDirty(true);
              }}
            />
          </FilterField>
        </FiltersPanel>

        {isMulti ? (
          <MultiTechReports
            techs={appliedTechs}
            start={appliedStart}
            end={appliedEnd}
            mode={mode}
            locationOf={locationOfTech}
            onOpen={openSingleTech}
          />
        ) : (<>
        {/* ── KPI Strip ── */}
        <div className="bp-kpi-wrap">
          <div className="bp-kpi-controls" ref={kpiMenuRef}>
            <button
              type="button"
              onClick={() => setKpiOpen((o) => !o)}
              className="bp-pill"
              aria-haspopup="menu"
              aria-expanded={kpiOpen}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', border: '1px solid var(--ds-line-strong)', background: 'var(--ds-surface-2)', color: 'var(--ds-ink)' }}
            >
              <span>Metrics: <strong>{PRESET_TAB_LABELS[kpiPreset]}</strong></span>
              <span style={{ opacity: 0.6 }}>· {visibleKpiCount}/{ALL_KPI_KEYS.length}</span>
              <FiChevronDown size={12} />
            </button>
            {kpiOpen && (
              <div role="menu" className="bp-cv-popover">
                {/* Tabs */}
                <div className="bp-cv-tabs" role="tablist">
                  {(['admin', 'tech', 'lm', 'custom'] as const).map((p) => {
                    const active = kpiPreset === p;
                    const isCustom = p === 'custom';
                    const cls = ['bp-cv-tab', active ? 'bp-cv-tab--active' : '', isCustom ? 'bp-cv-tab--disabled' : ''].filter(Boolean).join(' ');
                    return (
                      <button
                        key={p}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        disabled={isCustom}
                        onClick={isCustom ? undefined : () => selectKpiPreset(p as Exclude<PresetId, 'custom'>)}
                        title={isCustom ? "Auto-set when metrics don't match a preset" : undefined}
                        className={cls}
                      >
                        {PRESET_TAB_LABELS[p]}
                      </button>
                    );
                  })}
                </div>

                {/* Single card listing all metrics as toggle pills */}
                <div className="bp-cv-cards">
                  <div className="bp-cv-card">
                    <div className="bp-cv-card-header">
                      <div className="bp-cv-card-title-wrap">
                        <span className="bp-cv-card-title">Metrics</span>
                        <span className="bp-cv-card-counter">{visibleKpiCount}/{ALL_KPI_KEYS.length}</span>
                      </div>
                      <button type="button" onClick={resetKpiToAdmin} className="bp-cv-show-all">
                        Show all
                      </button>
                    </div>
                    <div className="bp-cv-card-divider" />
                    <div className="bp-cv-pills">
                      {KPI_DEFS.map((d) => {
                        const on = kpiVisibility[d.key];
                        return (
                          <button
                            key={d.key}
                            type="button"
                            onClick={() => toggleKpi(d.key)}
                            className={`bp-cv-pill ${on ? 'bp-cv-pill--on' : ''}`}
                            aria-pressed={on}
                          >
                            {d.label}
                            {on && <span aria-hidden className="bp-cv-pill-check">✓</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="bp-cv-footer">
                  <button type="button" onClick={resetKpiToAdmin} className="bp-cv-reset">
                    Reset to Admin View
                  </button>
                </div>
              </div>
            )}
          </div>

          <section className="bp-kpi-strip stagger">
            {kpiVisibility.assignedJobs && <BpKpi label="Assigned Jobs"  value={totals.ooa ? `${totals.assigned} · ${totals.ooa} OOA` : String(totals.assigned)} icon={<FiBriefcase size={14} />}   accent="indigo" />}
            {kpiVisibility.avgTicket    && <BpKpi label={totals.ooa ? 'Avg Ticket (excl. OOA)' : 'Avg Ticket'} value={formatCurrency(totals.avgTicket)}    icon={<FiPercent size={14} />}     accent="cyan" />}
            {kpiVisibility.jobProfit    && <BpKpi label="Job Profit"     value={formatCurrency(totals.profit)}       icon={<FiTrendingUp size={14} />}  accent="emerald" />}
            {kpiVisibility.avgClosedJob && <BpKpi label="Avg Closed Job" value={formatCurrency(totals.avgClosedJob)} icon={<FiCheckCircle size={14} />} accent="violet" />}
          </section>
        </div>

        {/* ── Mid Row: Status Pie + Snapshot ── */}
        <div className="bp-mid-row">

          {/* Status pie */}
          <div className="panel chart-card animate-fade-up">
            <div className="panel-header">
              <div>
                <p className="bp-section-kicker">Distribution</p>
                <h3>Jobs by Status</h3>
              </div>
              <span className="bp-pill">{statusTotal} total</span>
            </div>
            <div className="chart-body">
              <div className="pie-shell">
                {statusPieData.length ? (
                  <StatusPieChart data={statusPieData} PieTooltip={PieTooltip} />
                ) : (
                  <EmptyState size="sm" title="No data" />
                )}
              </div>
              <div className="legend">
                {statusPieData.map((item, idx) => (
                  <div
                    key={item.name || idx}
                    className="legend-row"
                    title={`${item.name}: ${item.value} (${item.percent}%)`}
                  >
                    <span className="dot" style={{ background: item.color }} />
                    <span className="label">{item.name}</span>
                    <span className="muted small">
                      {item.value} ({item.percent}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Snapshot card */}
          <div className="panel bp-snapshot animate-fade-up" style={{ animationDelay: '60ms' }}>
            <div className="panel-header">
              <div>
                <p className="bp-section-kicker">Closed Jobs Snapshot</p>
                <h3>Quick Totals</h3>
              </div>
            </div>
            {tableRows.length ? (
              <ul className="bp-snapshot-list">
                <li>
                  <span className="bp-snap-label">Total Paid</span>
                  <span className="bp-snap-value">{formatCurrency(closedTotals.paidSum)}</span>
                </li>
                <li>
                  <span className="bp-snap-label">Total Profit</span>
                  <span className="bp-snap-value">{formatCurrency(closedTotals.totalProfit)}</span>
                </li>
                <li>
                  <span className="bp-snap-label">{mode === 'location' ? '40% Payout' : 'Tech Payout'}</span>
                  <span className="bp-snap-value">{formatCurrency(closedTotals.shareAmount)}</span>
                </li>
                <li>
                  <span className="bp-snap-label">Cash Collected</span>
                  <span className="bp-snap-value">{formatCurrency(closedTotals.techPaidCash)}</span>
                </li>
                <li className="bp-snap-divider" />
                {arenaPrizes.lines.length > 0 && (
                  <li data-testid="arena-prize-quick-total">
                    <span className="bp-snap-label">🏆 Arena prize{arenaPrizes.lines.length > 1 ? 's' : ''}</span>
                    <span className="bp-snap-value">{formatCurrency(arenaPrizes.total)}</span>
                  </li>
                )}
                {/* Simplified settlement (locked 2026-06-07): just Balance
                    and Balance + Tips. Directional rows (LM Owes / Co. Owes)
                    were dropped to make the report easier to read. */}
                <li>
                  <span className="bp-snap-label bp-snap-strong">Balance</span>
                  <span className="bp-snap-value bp-snap-strong">
                    {formatCurrency(reportTotals.balance)}
                  </span>
                </li>
                {/* Tips line — informational. In Location mode, tips do not
                    affect the settlement balance; surfaced so the AM can see
                    total tech-tip activity for the period. */}
                <li style={{ paddingLeft: 16, opacity: 0.75 }}>
                  <span className="bp-snap-label">
                    ↳ Tips {mode === 'location' ? '(info only)' : ''}
                  </span>
                  <span className="bp-snap-value">{formatCurrency(closedTotals.tipsTotal)}</span>
                </li>
                <li>
                  <span className="bp-snap-label bp-snap-strong">
                    Balance + Tips {mode === 'location' ? <span style={{ fontWeight: 400, opacity: 0.6 }}>(info)</span> : null}
                  </span>
                  <span
                    className="bp-snap-value bp-snap-strong"
                    title={`Includes Net Tips of ${formatCurrency(closedTotals.tipsTotal)} owed to the technician`}
                  >
                    {formatCurrency(reportTotals.balanceWithTips)}
                  </span>
                </li>
              </ul>
            ) : (
              <EmptyState size="sm" title="No closed jobs" message="Apply filters or change date range." />
            )}
          </div>
        </div>

        {/* ── Main Table ── */}
        <div className="panel bp-table-panel animate-fade-up" style={{ animationDelay: '120ms' }}>
          <div className="panel-header">
            <div>
              <p className="bp-section-kicker">Detail</p>
              <h3>Closed Jobs Breakdown</h3>
            </div>
            <div ref={columnsMenuRef} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 10 }}>
              <button
                type="button"
                onClick={() => setColumnsOpen((o) => !o)}
                className="bp-pill"
                aria-haspopup="menu"
                aria-expanded={columnsOpen}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', border: '1px solid var(--ds-line-strong)', background: 'var(--ds-surface-2)', color: 'var(--ds-ink)' }}
              >
                <span>View: <strong>{PRESET_LABELS[columnsPreset]}</strong></span>
                <span style={{ opacity: 0.6 }}>· {totalVisibleCount}/{ALL_COL_KEYS.length}</span>
                <FiChevronDown size={12} />
              </button>
              <span className="bp-pill">{closedRows.length} rows</span>
              {columnsOpen && (
                <div role="menu" className="bp-cv-popover">
                  {/* Tabs */}
                  <div className="bp-cv-tabs" role="tablist">
                    {(['admin', 'tech', 'lm', 'custom'] as const).map((p) => {
                      const active = columnsPreset === p;
                      const isCustom = p === 'custom';
                      const cls = ['bp-cv-tab', active ? 'bp-cv-tab--active' : '', isCustom ? 'bp-cv-tab--disabled' : ''].filter(Boolean).join(' ');
                      return (
                        <button
                          key={p}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          disabled={isCustom}
                          onClick={isCustom ? undefined : () => selectColumnsPreset(p as Exclude<PresetId, 'custom'>)}
                          title={isCustom ? "Auto-set when columns don't match a preset" : undefined}
                          className={cls}
                        >
                          {PRESET_TAB_LABELS[p]}
                        </button>
                      );
                    })}
                  </div>

                  {/* Group cards */}
                  <div className="bp-cv-cards">
                    {COLUMN_GROUPS.map((g) => {
                      const grpVisible = visibleByGroup.find((v) => v.id === g.id)?.visibleCount ?? 0;
                      return (
                        <div key={g.id} className="bp-cv-card">
                          <div className="bp-cv-card-header">
                            <div className="bp-cv-card-title-wrap">
                              <span className="bp-cv-card-title">{g.label}</span>
                              <span className="bp-cv-card-counter">{grpVisible}/{g.cols.length}</span>
                            </div>
                            <button type="button" onClick={() => showAllInGroup(g.id)} className="bp-cv-show-all">
                              Show all
                            </button>
                          </div>
                          <div className="bp-cv-card-divider" />
                          <div className="bp-cv-pills">
                            {g.cols.map((c) => {
                              const on = columnsVisibility[c.key];
                              return (
                                <button
                                  key={c.key}
                                  type="button"
                                  onClick={() => toggleColumn(c.key)}
                                  className={`bp-cv-pill ${on ? 'bp-cv-pill--on' : ''}`}
                                  aria-pressed={on}
                                >
                                  {c.label}
                                  {on && <span aria-hidden className="bp-cv-pill-check">✓</span>}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Reset (secondary outline) */}
                  <div className="bp-cv-footer">
                    <button type="button" onClick={resetToFullAdmin} className="bp-cv-reset">
                      Reset to Full Admin View
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="balance-table" style={{ position: 'relative' }}>
            {loading && closedRows.length === 0 && <LoadingOverlay message="Loading balance report..." />}
            <table>
              <thead>
                <tr className="bp-group-row">
                  {visibleByGroup.filter((g) => g.visibleCount > 0).map((g) => (
                    <th key={g.id} colSpan={g.visibleCount} className={`bp-group ${g.cssClass}`}>{g.label}</th>
                  ))}
                </tr>
                <tr>
                  {visibleCols.map((c) => (
                    <th key={c.key}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableRows.map((job) => (
                  <tr key={job.id} className={job.status === 'Arena prize' ? 'bp-arena-prize-row' : undefined}
                    data-testid={job.status === 'Arena prize' ? 'arena-prize-row' : undefined}
                    style={job.status === 'Arena prize' ? { background: 'rgba(255, 196, 0, 0.10)', fontWeight: 600 } : undefined}>
                    {visibleCols.map((c) => c.renderBody(job))}
                  </tr>
                ))}
                {!tableRows.length && !loading && (
                  <tr className="empty-row">
                    <td colSpan={Math.max(1, totalVisibleCount)}>
                      <EmptyState
                        size="md"
                        title="No closed jobs"
                        message="Try a different date range or technician."
                      />
                    </td>
                  </tr>
                )}
              </tbody>
              {tableRows.length > 0 && totalVisibleCount > 0 && (
                <tfoot>
                  <tr className="totals-row">
                    {visibleByGroup[0].visibleCount > 0 && (
                      <td className="totals-cell" colSpan={visibleByGroup[0].visibleCount}>Totals</td>
                    )}
                    {visibleCols.slice(visibleByGroup[0].visibleCount).map((c) => (
                      c.renderTotal ? c.renderTotal(reportTotals) : <td key={c.key} />
                    ))}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
        </>)}

      </div>

      {/* ── PDF preview modal ─────────────────────────────────────────
          Inline modal with an iframe over the blob URL. The iframe
          uses the browser's built-in PDF viewer so the user can scroll,
          zoom, and download from there — or hit the Download button at
          the top to grab it via the same blob (no second network call). */}
      {pdfPreviewUrl && (
        <div
          className="no-print"
          onClick={closePdfPreview}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--ds-scrim)',
            backdropFilter: 'blur(4px)',
            zIndex: 10000,
            display: 'flex',
            alignItems: 'stretch',
            justifyContent: 'center',
            padding: '4vh 4vw',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              flex: 1,
              background: 'var(--ds-bg)',
              border: '1px solid var(--ds-line-strong)',
              borderRadius: 10,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: 'var(--ds-elev-3)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '12px 18px',
                background: 'var(--ds-surface-1)',
                borderBottom: '1px solid var(--ds-line)',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <span style={{ fontSize: 11, color: 'var(--ds-crm-2)', textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 700 }}>
                  PDF Preview
                </span>
                <span style={{ fontSize: 14, color: 'var(--ds-ink)', fontWeight: 600, marginTop: 2 }}>
                  {mode === 'tech' ? 'Tech' : 'Location'} Report — {titleSubject || '—'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  onClick={handleDownloadFromPreview}
                  className="bp-pdf-btn"
                  title="Download this PDF"
                >
                  <FiDownload size={14} />
                  Download
                </button>
                <button
                  type="button"
                  onClick={closePdfPreview}
                  className="bp-pdf-btn"
                  title="Close preview (Esc)"
                  style={{ background: 'var(--ds-surface-2)', color: 'var(--ds-ink-2)', borderColor: 'var(--ds-line-strong)' }}
                >
                  <FiX size={14} />
                  Close
                </button>
              </div>
            </div>
            <iframe
              title="PDF preview"
              src={pdfPreviewUrl}
              style={{ flex: 1, width: '100%', border: 'none', background: 'var(--ds-bg)' }}
            />
          </div>
        </div>
      )}
    </main>
  );
}

/* ────────────── BP KPI tile ────────────── */

type BpAccent = 'indigo' | 'cyan' | 'emerald' | 'violet' | 'red' | 'amber';

/* KPI cards share one restrained CRM accent. The accent prop is kept so call
   sites and ordering are untouched, but a card's position no longer picks a
   hue — positional decoration is not a categorical palette. (Only indigo,
   cyan, emerald and violet have call sites; red and amber are unreachable but
   stay because Record<BpAccent, …> requires every key.) */
const BP_KPI_ACCENT = {
  bg:     'var(--ds-crm-wash)',
  border: 'var(--ds-crm-line)',
  text:   'var(--ds-crm-text)',
  glow:   'var(--ds-crm-wash)',
};
const bpAccents: Record<BpAccent, typeof BP_KPI_ACCENT> = {
  indigo: BP_KPI_ACCENT, cyan: BP_KPI_ACCENT, emerald: BP_KPI_ACCENT,
  violet: BP_KPI_ACCENT, red:  BP_KPI_ACCENT, amber:   BP_KPI_ACCENT,
};

function BpKpi({ label, value, icon, accent }: { label: string; value: string; icon: ReactNode; accent: BpAccent }) {
  const a = bpAccents[accent];
  return (
    <div className="bp-kpi hover-lift">
      <div
        className="bp-kpi-glow"
        style={{ background: `radial-gradient(circle at top right, ${a.glow}, transparent 70%)` }}
      />
      <div className="bp-kpi-row">
        <div className="bp-kpi-icon" style={{ background: a.bg, color: a.text, border: `1px solid ${a.border}` }}>
          {icon}
        </div>
        <span className="bp-kpi-label">{label}</span>
      </div>
      <div className="bp-kpi-value">{value}</div>
    </div>
  );
}
