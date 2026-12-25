'use client';

// Jobs table — Daily & Weekly verification + change history (owner spec
// 2026-12-25). Everything shown here is derived by the server (lib/job-revision);
// these components only display it and call the server, which re-checks
// permissions and revisions on every action.
//
// Visual language (spec §12), always icon + words, never colour alone:
//   blue check   daily verified        green shield  weekly verified (the V)
//   amber clock  changed after verify  neutral dot   not verified

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { FiCheck, FiCircle, FiClock, FiEdit3, FiLoader, FiShield, FiX } from 'react-icons/fi';
import type { JobRow } from '@/types/job';
import type { UseJobDataReturn, VerificationSummary } from '@/app/utils/useJobData';
import { getRowId } from '@/app/utils/jobUtils';

type View = {
  rev: number;
  status: 'not_verified' | 'daily_current' | 'daily_stale' | 'weekly_current' | 'weekly_stale';
  pendingExternal: boolean;
  daily: { rev: number; by: string | null; at: string | null; current: boolean } | null;
  weekly: { rev: number; by: string | null; at: string | null; current: boolean; legacy: boolean } | null;
  changesSinceDaily: number;
  changesSinceWeekly: number;
  correction: {
    count: number; at: string | null; by: string | null; source: string; pending: boolean;
    changes: Array<{ field: string; label: string; financial: boolean; from: unknown; to: unknown }>;
  } | null;
};

const TONE = {
  info: { bg: 'var(--ds-info-soft)', fg: 'var(--ds-info-text)', line: 'var(--ds-info-line)' },
  ok: { bg: 'var(--ds-ok-soft)', fg: 'var(--ds-ok-text)', line: 'var(--ds-ok-line)' },
  warn: { bg: 'var(--ds-warn-soft)', fg: 'var(--ds-warn-text)', line: 'var(--ds-warn-line)' },
  neutral: { bg: 'var(--ds-neutral-wash)', fg: 'var(--ds-neutral-text)', line: 'var(--ds-neutral-line)' },
  crit: { bg: 'var(--ds-crit-soft)', fg: 'var(--ds-crit-text)', line: 'var(--ds-crit-line)' },
} as const;
type Tone = keyof typeof TONE;

const STATUS: Record<View['status'], { label: string; short: string; tone: Tone; icon: ReactElement }> = {
  not_verified: { label: 'Not verified', short: 'Not verified', tone: 'neutral', icon: <FiCircle aria-hidden /> },
  daily_current: { label: 'Daily verified — unchanged', short: 'Daily', tone: 'info', icon: <FiCheck aria-hidden /> },
  daily_stale: { label: 'Changed after daily verification', short: 'Changed', tone: 'warn', icon: <FiClock aria-hidden /> },
  weekly_current: { label: 'Weekly verified', short: 'Weekly', tone: 'ok', icon: <FiShield aria-hidden /> },
  weekly_stale: { label: 'Changed after weekly verification', short: 'Changed', tone: 'warn', icon: <FiClock aria-hidden /> },
};

const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';

const fmtVal = (v: unknown, financial: boolean) => {
  if (v === '' || v === null || v === undefined) return '—';
  if (financial && typeof v === 'number') return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
};

function Chip({ tone, icon, children, title }: { tone: Tone; icon?: ReactElement; children: React.ReactNode; title?: string }) {
  const t = TONE[tone];
  return (
    <span title={title} style={{
      display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 999,
      background: t.bg, color: t.fg, border: `1px solid ${t.line}`, fontSize: 11.5, fontWeight: 600, whiteSpace: 'nowrap',
    }}>{icon}{children}</span>
  );
}

/* ── Table cell ───────────────────────────────────────────────────────── */

export function VerificationCell({ row, data }: { row: JobRow; data: UseJobDataReturn }) {
  const v = (row as any)._verify as View | undefined;
  const [open, setOpen] = useState(false);
  if (!v) return <span />;
  const s = STATUS[v.status];
  const id = getRowId(row);
  const verifying = data.verifyingIds.includes(id);
  const changes = v.weekly ? v.changesSinceWeekly : v.daily ? v.changesSinceDaily : 0;
  const canDaily = data.can('crm:jobs:verify_daily');
  const canHistory = data.can('crm:jobs:history');
  const title = [
    s.label,
    v.daily ? `Daily: ${v.daily.by ?? '—'} ${when(v.daily.at)} (rev ${v.daily.rev})` : 'Never daily verified',
    v.weekly ? `Weekly: ${v.weekly.by ?? (v.weekly.legacy ? 'before tracking' : '—')} ${when(v.weekly.at)} (rev ${v.weekly.rev})` : 'No weekly V',
    v.pendingExternal ? 'Changed outside the CRM — will be recorded' : '',
  ].filter(Boolean).join('\n');

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
      <Chip tone={s.tone} icon={s.icon} title={title}>{s.short}</Chip>
      {v.correction && (() => {
        const c = v.correction;
        // Exactly what the latest correction changed, on hover; full history on click.
        const detail = [
          `Correction made${c.count > 1 ? ` (${c.count} times)` : ''} — latest:`,
          ...c.changes.map((x) => `${x.label}: ${fmtVal(x.from, x.financial)} → ${fmtVal(x.to, x.financial)}`),
          c.pending ? 'Changed outside the CRM (not yet recorded)'
            : `by ${c.by ?? (c.source === 'external' ? 'outside the CRM' : 'system')}${c.at ? `, ${when(c.at)}` : ''}`,
        ].join('\n');
        const label = <>Correction made{c.count > 1 ? ` ×${c.count}` : ''}</>;
        return canHistory ? (
          <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(true); }} title={detail}
            aria-label={`Correction made${c.count > 1 ? ` ${c.count} times` : ''}. Latest: ${c.changes.map((x) => x.label).join(', ')}. Show history`}
            style={{ border: 0, padding: 0, background: 'transparent', cursor: 'pointer' }}>
            <Chip tone="crit" icon={<FiEdit3 aria-hidden />}>{label}</Chip>
          </button>
        ) : <Chip tone="crit" icon={<FiEdit3 aria-hidden />} title={detail}>{label}</Chip>;
      })()}
      {changes > 0 && !v.correction && (
        canHistory ? (
          <button type="button" className="icon-btn warn" style={{ width: 'auto', padding: '0 7px', fontSize: 11.5 }}
            onClick={(e) => { e.stopPropagation(); setOpen(true); }}
            title="Show what changed" aria-label={`${changes} change${changes === 1 ? '' : 's'} since verification — show history`}>
            {changes} change{changes === 1 ? '' : 's'}
          </button>
        ) : <span style={{ fontSize: 11.5, color: 'var(--ds-warn-text)' }}>{changes} change{changes === 1 ? '' : 's'}</span>
      )}
      {canHistory && changes === 0 && (
        <button type="button" className="icon-btn" onClick={(e) => { e.stopPropagation(); setOpen(true); }}
          title="Change history" aria-label="Change history"><FiClock /></button>
      )}
      {canDaily && !v.daily?.current && (
        <button type="button" className="icon-btn" disabled={verifying}
          style={{ color: 'var(--ds-info-text)' }}
          onClick={(e) => { e.stopPropagation(); data.verifyDailyRow(row); }}
          title={`Daily-verify revision ${v.rev}`} aria-label="Daily verify">
          {verifying ? <FiLoader className="spin" /> : <FiCheck />}
        </button>
      )}
      {canDaily && v.daily?.current && (
        <button type="button" className="icon-btn warn" disabled={verifying}
          onClick={(e) => { e.stopPropagation(); data.undoDailyRow(row); }}
          title={`Undo the daily verification (${v.daily.by ?? '—'}). It stays in the history.`} aria-label="Undo daily verification">
          {verifying ? <FiLoader className="spin" /> : <FiX />}
        </button>
      )}
      {open && <HistoryDrawer jobId={id} title={String((row as any).clientName || (row as any).address || id)} data={data} onClose={() => setOpen(false)} />}
    </span>
  );
}

/* ── History drawer (spec §6) ─────────────────────────────────────────── */

type Event = {
  correction?: boolean;
  _id: string; type: string; fromRev: number; toRev: number; at: string; reason: string | null; source: string;
  actor: { name: string } | null;
  changes: Array<{ field: string; label: string; financial: boolean; advances: boolean; from: unknown; to: unknown }>;
};

const EVENT_LABEL: Record<string, string> = {
  created: 'Job created', changed: 'Changed', logged: 'Updated (does not affect verification)',
  external: 'Changed outside the CRM', deleted: 'Job deleted',
  verify_daily: 'Daily verified', unverify_daily: 'Daily verification removed', verify_weekly: 'Weekly verified (V)', unverify_weekly: 'Weekly V removed',
};
const SOURCE_LABEL: Record<string, string> = {
  'crm-ui': 'Jobs table', 'crm-ui-create': 'Jobs table', 'crm-ui-delete': 'Jobs table',
  'weekly-verify': 'V button', 'bulk-weekly-verify': 'Bulk weekly verify', 'daily-verify': 'Daily verify',
  'scanpay-invoice-link': 'ScanPay invoice link', 'scanpay-auto-link': 'Nightly ScanPay auto-link',
  'scanpay-action': 'ScanPay actions', external: 'Outside the CRM (script / database / other app)',
};

export function HistoryDrawer({ jobId, title, data, onClose }: { jobId: string; title: string; data: UseJobDataReturn; onClose: () => void }) {
  const [events, setEvents] = useState<Event[] | null>(null);
  useEffect(() => { data.loadHistory(jobId).then((e) => setEvents((e as Event[]) ?? [])); }, [jobId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const ordered = useMemo(() => [...(events ?? [])].reverse(), [events]);

  return (
    <div role="dialog" aria-modal="true" aria-label="Change history"
      onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'var(--ds-scrim)', zIndex: 1100, display: 'flex', justifyContent: 'flex-end' }}>
      <div style={{
        width: 'min(520px, 100vw)', height: '100%', overflowY: 'auto', background: 'var(--ds-surface-1)',
        borderLeft: '1px solid var(--ds-line)', boxShadow: 'var(--ds-elev-3)', padding: 18, whiteSpace: 'normal', textAlign: 'left',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <h3 style={{ margin: 0, fontSize: 16, color: 'var(--ds-ink)' }}>Change history</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><FiX /></button>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--ds-ink-2)', marginBottom: 14 }}>{title} · newest first</div>
        {events === null && <div style={{ color: 'var(--ds-ink-2)' }}><FiLoader className="spin" /> Loading…</div>}
        {events && events.length === 0 && (
          <div style={{ color: 'var(--ds-ink-2)', fontSize: 13 }}>
            No recorded changes yet. Tracking started on 2026-12-25; earlier edits were not recorded.
          </div>
        )}
        <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 }}>
          {ordered.map((e) => {
            const isVerify = e.type.startsWith('verify') || e.type.startsWith('unverify');
            const tone: Tone = e.type === 'verify_weekly' ? 'ok' : e.type === 'verify_daily' ? 'info'
              : e.type === 'logged' || e.type === 'created' ? 'neutral' : 'warn';
            return (
              <li key={e._id} style={{ border: `1px solid ${TONE[tone].line}`, background: TONE[tone].bg, borderRadius: 10, padding: '9px 11px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12.5 }}>
                  <b style={{ color: TONE[tone].fg, display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {e.type === 'verify_weekly' ? <FiShield aria-hidden /> : e.type === 'verify_daily' ? <FiCheck aria-hidden /> : isVerify ? null : <FiClock aria-hidden />}{' '}
                    {EVENT_LABEL[e.type] ?? e.type}
                  </b>
                  <span style={{ color: 'var(--ds-ink-2)' }}>{when(e.at)}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--ds-ink-2)', marginTop: 2 }}>
                  {e.actor?.name ? <>by <b style={{ color: 'var(--ds-ink)' }}>{e.actor.name}</b></> : <i>no person (system)</i>}
                  {' · '}{SOURCE_LABEL[e.source] ?? e.source}
                  {' · '}rev {e.fromRev === e.toRev ? e.toRev : `${e.fromRev} → ${e.toRev}`}
                </div>
                {e.correction && (
                  <div style={{ marginTop: 5 }}>
                    <Chip tone="crit" icon={<FiEdit3 aria-hidden />}>Correction — changed after the job was verified</Chip>
                  </div>
                )}
                {e.changes.length > 0 && (
                  <div style={{ fontSize: 12.5, marginTop: 5, color: 'var(--ds-ink)' }}>
                    {e.changes.length === 1 ? 'Changed exactly 1 field:' : `Changed exactly ${e.changes.length} fields:`}
                  </div>
                )}
                {e.reason && <div style={{ fontSize: 12.5, marginTop: 4, color: 'var(--ds-ink)' }}>Reason: “{e.reason}”</div>}
                {e.changes.length > 0 && (
                  <table style={{ width: '100%', marginTop: 6, fontSize: 12.5, borderCollapse: 'collapse' }}>
                    <tbody>
                      {e.changes.map((c) => (
                        <tr key={c.field} style={{ borderTop: '1px solid var(--ds-line)' }}>
                          <td style={{ textAlign: 'left', padding: '3px 6px 3px 0', color: 'var(--ds-ink)', fontWeight: c.financial ? 700 : 500 }}>
                            {c.financial && <span title="Financial field" aria-label="Financial" style={{ marginRight: 4 }}>$</span>}{c.label}
                          </td>
                          <td style={{ textAlign: 'left', padding: 3, color: 'var(--ds-ink-2)', textDecoration: 'line-through' }}>{fmtVal(c.from, c.financial)}</td>
                          <td style={{ textAlign: 'left', padding: 3, color: 'var(--ds-ink)' }}>→ {fmtVal(c.to, c.financial)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

/* ── Save confirmation (spec §7) ──────────────────────────────────────── */

export function ChangeConfirmModal({ data }: { data: UseJobDataReturn }) {
  const p = data.pendingChange;
  const [reason, setReason] = useState('');
  useEffect(() => { setReason(''); }, [p]);
  if (!p) return null;
  const needReason = p.requiresReason;
  const invalidates = p.changes.some((c) => c.advances);
  return (
    <div role="dialog" aria-modal="true" aria-label="Confirm changes"
      style={{ position: 'fixed', inset: 0, background: 'var(--ds-scrim)', zIndex: 1100, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: 70, overflowY: 'auto' }}>
      <div style={{ width: 'min(560px, 96vw)', background: 'var(--ds-surface-1)', border: '1px solid var(--ds-line)', borderRadius: 14, padding: 18, boxShadow: 'var(--ds-elev-3)' }}>
        <h3 style={{ margin: '0 0 4px', fontSize: 16, color: 'var(--ds-ink)' }}>Review your changes</h3>
        <div style={{ fontSize: 12.5, color: 'var(--ds-ink-2)', marginBottom: 10 }}>
          Calculated by the server from what is saved now. Every change below is recorded in the job&apos;s history.
        </div>
        <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse', marginBottom: 12 }}>
          <tbody>
            {p.changes.map((c) => (
              <tr key={c.field} style={{ borderTop: '1px solid var(--ds-line)' }}>
                <td style={{ textAlign: 'left', padding: '5px 6px 5px 0', fontWeight: c.financial ? 700 : 500, color: 'var(--ds-ink)' }}>
                  {c.financial && <span aria-label="Financial" title="Financial field">$ </span>}{c.label}
                </td>
                <td style={{ textAlign: 'left', padding: 5, color: 'var(--ds-ink-2)', textDecoration: 'line-through' }}>{fmtVal(c.from, c.financial)}</td>
                <td style={{ textAlign: 'left', padding: 5, color: 'var(--ds-ink)' }}>→ {fmtVal(c.to, c.financial)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {invalidates && (
          <div style={{ fontSize: 12.5, color: 'var(--ds-warn-text)', background: 'var(--ds-warn-soft)', border: '1px solid var(--ds-warn-line)', borderRadius: 8, padding: '6px 9px', marginBottom: 10 }}>
            <FiClock aria-hidden /> This changes the job, so any daily or weekly verification will need to be done again.
          </div>
        )}
        <label style={{ display: 'block', fontSize: 12.5, fontWeight: 600, color: 'var(--ds-ink)', marginBottom: 4 }}>
          Reason for change {needReason ? <span style={{ color: 'var(--ds-crit-text)' }}>(required — this job is verified)</span> : <span style={{ color: 'var(--ds-ink-2)', fontWeight: 400 }}>(optional)</span>}
        </label>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} autoFocus
          style={{ width: '100%', boxSizing: 'border-box', borderRadius: 8, border: '1px solid var(--ds-line-strong)', background: 'var(--ds-surface-2)', color: 'var(--ds-ink)', padding: 8, fontSize: 13 }} />
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
          <button type="button" className="btn-ghost" onClick={() => data.resolvePendingChange(null)}>Cancel</button>
          <button type="button" className="btn-primary" disabled={needReason && !reason.trim()}
            onClick={() => data.resolvePendingChange(reason.trim())}>Save changes</button>
        </div>
      </div>
    </div>
  );
}

/* ── Weekly verification workspace (spec §9, §10) ─────────────────────── */

const CHANGED_GROUPS: Array<[string, string]> = [
  ['amount', 'Amount'], ['tip', 'Tip'], ['parts', 'Parts'], ['payment', 'Payment method'],
  ['technician', 'Technician'], ['provider', 'Provider'], ['location', 'Area Manager / location'], ['status_date', 'Status / date'],
];

export function VerificationPanel({ data }: { data: UseJobDataReturn }) {
  const [open, setOpen] = useState(false);
  const [sum, setSum] = useState<VerificationSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [bulk, setBulk] = useState<{ stage: 'confirm' | 'running' | 'done'; candidates: Array<{ id: string; rev: number }>; result?: any } | null>(null);
  const canBulk = data.can('crm:jobs:verify_bulk') && data.can('crm:jobs:approve');
  const scopeKey = JSON.stringify([data.activeFilters, data.activeFilterLogic, data.search]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try { setSum(await data.loadVerificationSummary()); } finally { setLoading(false); }
  }, [data]);
  useEffect(() => { if (open) refresh(); }, [open, scopeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const f = data.verifyFilter;
  const pick = (verify: string, vchanged = '') =>
    data.setVerifyFilter(f.verify === verify && f.vchanged === vchanged ? { verify: '', vchanged: '' } : { verify, vchanged });

  const cards: Array<{ key: string; label: string; value: number | undefined; tone: Tone; icon: ReactElement }> = [
    { key: '', label: 'Total jobs', value: sum?.total, tone: 'neutral', icon: <FiCircle aria-hidden /> },
    { key: 'daily_current', label: 'Daily verified — unchanged', value: sum?.dailyCurrent, tone: 'info', icon: <FiCheck aria-hidden /> },
    { key: 'never_daily', label: 'Never daily verified', value: sum?.neverDaily, tone: 'neutral', icon: <FiCircle aria-hidden /> },
    { key: 'daily_stale', label: 'Changed after daily', value: sum?.dailyStale, tone: 'warn', icon: <FiClock aria-hidden /> },
    { key: 'weekly_current', label: 'Weekly verified', value: sum?.weeklyCurrent, tone: 'ok', icon: <FiShield aria-hidden /> },
    { key: 'weekly_stale', label: 'Changed after weekly', value: sum?.weeklyStale, tone: 'warn', icon: <FiClock aria-hidden /> },
    { key: 'remaining_weekly', label: 'Remaining weekly review', value: sum?.remaining, tone: 'warn', icon: <FiShield aria-hidden /> },
    { key: 'corrected', label: 'Corrections made', value: sum?.corrected, tone: 'crit', icon: <FiEdit3 aria-hidden /> },
  ];

  async function startBulk() {
    const c = await data.bulkPreview();
    if (c) setBulk({ stage: 'confirm', candidates: c });
  }
  async function runBulk() {
    if (!bulk) return;
    setBulk({ ...bulk, stage: 'running' });
    const r = await data.bulkRun(bulk.candidates);
    setBulk({ ...bulk, stage: 'done', result: r });
    refresh();
  }

  return (
    <section style={{ border: '1px solid var(--ds-line)', borderRadius: 12, background: 'var(--ds-surface-1)', padding: '10px 12px', margin: '8px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className={open ? 'btn-primary' : 'btn-ghost'} onClick={() => setOpen((o) => !o)} aria-expanded={open}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
          <FiShield aria-hidden /> Verification mode
        </button>
        {(f.verify || f.vchanged) && (
          <Chip tone="info">
            Filtered: {cards.find((c) => c.key === f.verify)?.label ?? ''}{f.vchanged ? ` · changed ${CHANGED_GROUPS.find(([k]) => k === f.vchanged)?.[1]}` : ''}
            <button type="button" onClick={() => data.setVerifyFilter({ verify: '', vchanged: '' })} aria-label="Clear verification filter"
              style={{ border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, marginLeft: 4 }}><FiX /></button>
          </Chip>
        )}
      </div>
      {open && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--ds-ink-2)', marginBottom: 8 }}>
            Counts cover every job matching the table&apos;s filters (all pages). Set a date range with the filters to review a week. Click a card to filter the table.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
            {cards.map((c) => {
              const active = f.verify === c.key && !f.vchanged && c.key !== '';
              return (
                <button key={c.key || 'total'} type="button" onClick={() => c.key ? pick(c.key) : data.setVerifyFilter({ verify: '', vchanged: '' })}
                  aria-pressed={active}
                  style={{
                    textAlign: 'left', cursor: 'pointer', borderRadius: 10, padding: '8px 10px',
                    background: TONE[c.tone].bg, color: TONE[c.tone].fg,
                    border: `${active ? 2 : 1}px solid ${active ? 'var(--ds-focus)' : TONE[c.tone].line}`,
                  }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, display: 'flex', gap: 5, alignItems: 'center' }}>{c.icon}{c.label}</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--ds-ink)' }}>{loading && c.value === undefined ? '…' : (c.value ?? '—').toLocaleString()}</div>
                </button>
              );
            })}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 10, fontSize: 12.5 }}>
            <span style={{ color: 'var(--ds-ink-2)' }}>Changed since verification:</span>
            {CHANGED_GROUPS.map(([k, label]) => {
              const n = sum?.changedBy?.[k];
              const active = f.vchanged === k;
              return (
                <button key={k} type="button" onClick={() => pick('', k)} aria-pressed={active}
                  className={active ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 9px', fontSize: 12 }}>
                  {label}{typeof n === 'number' ? ` · ${n}` : ''}
                </button>
              );
            })}
          </div>
          {canBulk && (
            <div style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button type="button" className="btn-primary" onClick={startBulk} disabled={!sum?.bulkEligible}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <FiShield aria-hidden /> Weekly Verify All Unchanged Jobs{typeof sum?.bulkEligible === 'number' ? ` (${sum.bulkEligible})` : ''}
              </button>
              <span style={{ fontSize: 12, color: 'var(--ds-ink-2)' }}>Only jobs daily-verified and unchanged since. Each is re-checked when you confirm.</span>
            </div>
          )}
          {sum && sum.reconciled > 0 && (
            <div style={{ fontSize: 12, color: 'var(--ds-warn-text)', marginTop: 8 }}>
              <FiClock aria-hidden /> {sum.reconciled} job{sum.reconciled === 1 ? ' was' : 's were'} changed outside the CRM; the change{sum.reconciled === 1 ? ' is' : 's are'} now recorded in the history.
            </div>
          )}
        </div>
      )}
      {bulk && (
        <div role="dialog" aria-modal="true" aria-label="Bulk weekly verification"
          style={{ position: 'fixed', inset: 0, background: 'var(--ds-scrim)', zIndex: 1100, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: 80 }}>
          <div style={{ width: 'min(480px, 94vw)', background: 'var(--ds-surface-1)', border: '1px solid var(--ds-line)', borderRadius: 14, padding: 18, boxShadow: 'var(--ds-elev-3)' }}>
            <h3 style={{ margin: '0 0 8px', fontSize: 16, color: 'var(--ds-ink)' }}>Weekly verify unchanged jobs</h3>
            {bulk.stage === 'confirm' && (
              <>
                <p style={{ fontSize: 13.5, color: 'var(--ds-ink)' }}>
                  <b>{bulk.candidates.length}</b> job{bulk.candidates.length === 1 ? '' : 's'} in the current filters were daily-verified and have not changed since.
                  They will get your weekly V. Any job that changes before this runs is skipped and reported.
                </p>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="btn-ghost" onClick={() => setBulk(null)}>Cancel</button>
                  <button type="button" className="btn-primary" disabled={!bulk.candidates.length} onClick={runBulk}>Verify {bulk.candidates.length}</button>
                </div>
              </>
            )}
            {bulk.stage === 'running' && <p style={{ color: 'var(--ds-ink-2)' }}><FiLoader className="spin" /> Verifying…</p>}
            {bulk.stage === 'done' && (
              <>
                {bulk.result ? (
                  <ul style={{ fontSize: 13.5, color: 'var(--ds-ink)', paddingLeft: 18 }}>
                    <li><b>{bulk.result.verified.length}</b> weekly verified</li>
                    <li><b>{bulk.result.skippedChanged.length}</b> skipped — changed since the count</li>
                    <li><b>{bulk.result.alreadyVerified.length}</b> already weekly verified</li>
                    <li><b>{bulk.result.failed.length}</b> other failures{bulk.result.failed.length ? `: ${bulk.result.failed.slice(0, 3).map((x: any) => x.error).join('; ')}` : ''}</li>
                  </ul>
                ) : <p style={{ color: 'var(--ds-crit-text)' }}>The verification did not run.</p>}
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="button" className="btn-primary" onClick={() => setBulk(null)}>Close</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
