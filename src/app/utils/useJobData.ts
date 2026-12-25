import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthUser } from '../../types/user';
import type { JobRow, JobStatus, Location, Provider, Technician } from '../../types/job';
import type { User } from '../../types/user';
import { useEntityData, type EntityFilterRule, type UseEntityDataReturn } from './useEntityData';
import {
  getRowId,
  normalizeRow,
  normalizeApprovals,
  numberFields,
} from './jobUtils';

type Snackbar = { message: string; type: 'success' | 'error' } | null;

export type FilterRule = EntityFilterRule<JobRow>;

// Job-specific options for useEntityData
const jobEntityOptions = {
  endpoint: '/api/jobs',
  normalizeRow: normalizeRow,
  makeDraftRow: (user: AuthUser | null): JobRow & { _id: string } => ({
    _id: `temp_${Date.now()}`,
    tech: '',
    status: '',
    date: new Date().toISOString().split('T')[0],
    address: '',
    location: '',
    totalAmount: 0,
    techPaidCash: 0,
    totalPaidCard: 0,
    totalPaidCompanyCheck: 0,
    totalPaidFinance: 0,
    totalPaidCompanyCash: 0,
    techParts: 0,
    companyParts: 0,
    provider: '',
    tipsCard: 0,
    tipsFinance: 0,
    tipsCompanyCash: 0,
    tipsCheck: 0,
    clientName: '',
    clientPhoneNumber: '',
    approvals: [],
    notes: '',
    needTracking: false,
  }),
  numberFields: numberFields as unknown as Array<keyof JobRow>,
  booleanFields: ['needTracking'] as Array<keyof JobRow>,
};

/** A save waiting for the editor to confirm the real changes (spec §7). */
export type PendingChange = {
  row: JobRow;
  changes: Array<{ field: string; label: string; group: string; financial: boolean; advances: boolean; from: unknown; to: unknown }>;
  requiresReason: boolean;
};

export type VerificationSummary = {
  total: number; dailyCurrent: number; neverDaily: number; dailyStale: number;
  weeklyCurrent: number; weeklyStale: number; remaining: number; corrected: number;
  changedBy: Record<string, number>; bulkEligible: number | null; reconciled: number;
};

export type UseJobDataReturn = UseEntityDataReturn<JobRow> & {
  lookups: {
    statuses: JobStatus[];
    locations: Location[];
    providers: Provider[];
    techs: Technician[];
    users: User[];
  };
  approvalIds: string[];
  approvalIdsRef: React.MutableRefObject<string[]>;
  confirmRow: (row: JobRow) => Promise<void>;
  adminNames: Set<string>;
  officeNames: Set<string>;
  // Job verification + change tracking (owner spec 2026-12-25).
  pendingChange: PendingChange | null;
  resolvePendingChange: (reason: string | null) => void;
  verifyFilter: { verify: string; vchanged: string };
  setVerifyFilter: (f: { verify: string; vchanged: string }) => void;
  verifyDailyRow: (row: JobRow) => Promise<void>;
  undoDailyRow: (row: JobRow) => Promise<void>;
  verifyingIds: string[];
  loadVerificationSummary: () => Promise<VerificationSummary | null>;
  bulkPreview: () => Promise<Array<{ id: string; rev: number }> | null>;
  bulkRun: (confirmed: Array<{ id: string; rev: number }>) => Promise<{ verified: string[]; skippedChanged: string[]; alreadyVerified: string[]; failed: { id: string; error: string }[] } | null>;
  loadHistory: (jobId: string) => Promise<any[] | null>;
  can: (perm: string) => boolean;
};

export const useJobData = (
  user: AuthUser | null,
  setSnackbar: (value: Snackbar) => void,
  sortBy: keyof JobRow | null,
  sortDir: 'asc' | 'desc'
): UseJobDataReturn => {
  // Verification filters ride along with the table's own query.
  const [verifyFilter, setVerifyFilterState] = useState<{ verify: string; vchanged: string }>({ verify: '', vchanged: '' });
  const extraParams = useMemo(() => ({ verify: verifyFilter.verify, vchanged: verifyFilter.vchanged }), [verifyFilter]);
  // Use the base entity data hook
  const entityData = useEntityData<JobRow>(user, setSnackbar, sortBy, sortDir, jobEntityOptions, extraParams);

  // Job-specific state
  const [approvalIds, setApprovalIds] = useState<string[]>([]);
  const approvalIdsRef = useRef<string[]>([]);
  // hiddenColumns handled by useEntityData now
  const [lookups, setLookups] = useState<{
    statuses: JobStatus[];
    locations: Location[];
    providers: Provider[];
    techs: Technician[];
    users: User[];
  }>({ statuses: [], locations: [], providers: [], techs: [], users: [] });
  const hasLoadedRef = useRef(false);

  // Sync approvalIds ref
  useEffect(() => {
    approvalIdsRef.current = approvalIds;
  }, [approvalIds]);

  // Load lookups
  useEffect(() => {
    if (hasLoadedRef.current) return;
    hasLoadedRef.current = true;

    const fetchList = async <T,>(url: string) => {
      try {
        const res = await fetch(`${url}?page=1&pageSize=500`);
        if (!res.ok) throw new Error(`Failed to load ${url}`);
        const json = await res.json();
        if (Array.isArray(json?.rows)) return json.rows as T[];
        if (Array.isArray(json)) return json as T[];
        return [];
      } catch (err) {
        console.error(`Failed to load ${url}`, err);
        return [];
      }
    };

    const loadLookups = async () => {
      const [statuses, locations, providers, techs, users] = await Promise.all([
        fetchList<JobStatus>('/api/job-statuses'),
        fetchList<Location>('/api/locations'),
        fetchList<Provider>('/api/providers'),
        fetchList<Technician>('/api/techs'),
        fetchList<User>('/api/users'),
      ]);
      setLookups({ statuses, locations, providers, techs, users });
    };

    loadLookups();
  }, []);

  // Job-specific confirmRow function
  const confirmRow = useCallback(
    async (row: JobRow) => {
      if (!user?.name) {
        setSnackbar({ message: 'Please log in to confirm rows', type: 'error' });
        return;
      }

      const rowId = getRowId(row);
      if (!rowId) {
        setSnackbar({ message: 'Cannot confirm row without ID', type: 'error' });
        return;
      }

      const approvals = normalizeApprovals((row as any).approvals);
      const adminNames = new Set((lookups.users ?? []).filter((u) => u.type === 'admin').map((u) => u.name));
      const hasAdminApproval = approvals.some((a) => adminNames.has(a));
      if (user?.type === 'office' && hasAdminApproval) {
        setSnackbar({ message: 'Admin already approved. Office cannot change approvals.', type: 'error' });
        return;
      }
      const alreadyConfirmed = approvals.includes(user.name);
      const updatedApprovals = alreadyConfirmed
        ? approvals.filter((a) => a !== user.name)
        : [...approvals, user.name];

      setApprovalIds((s) => [...s, String(rowId)]);
      try {
        const res = await fetch('/api/jobs', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // The revision the reviewer is looking at: if the job changed since,
          // the server refuses instead of approving a version nobody saw.
          body: JSON.stringify({ _id: rowId, approvals: updatedApprovals, _expectedRev: (row as any)._verify?.rev }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          console.error('Approval update failed', data);
          setSnackbar({ message: data?.error ? String(data.error) : 'Failed to update approvals', type: 'error' });
          if (res.status === 409) entityData.fetchPage(entityData.page);
          return;
        }

        const message = alreadyConfirmed ? 'Approval removed' : 'Row confirmed';
        setSnackbar({ message, type: 'success' });

        entityData.setRowData((prev) =>
          prev.map((r) => {
            const rid = getRowId(r);
            if (rid !== rowId) return r;
            return data?.updated ? normalizeRow(data.updated) : { ...r, approvals: normalizeApprovals(updatedApprovals) };
          })
        );
      } catch (err) {
        console.error('Error updating approvals', err);
        setSnackbar({ message: 'Failed to update approvals', type: 'error' });
      } finally {
        setApprovalIds((s) => s.filter((x) => x !== String(rowId)));
      }
    },
    [setSnackbar, user, lookups.users, entityData.setRowData, entityData.fetchPage, entityData.page]
  );

  /* ── Job verification + change tracking ───────────────────────────── */

  const can = useCallback((perm: string) => (user?.permissions ?? []).includes(perm), [user]);

  const setVerifyFilter = useCallback((f: { verify: string; vchanged: string }) => {
    setVerifyFilterState(f);
    entityData.setPage(1);
  }, [entityData]);

  /** The table's current filters as a query string (same scope as the list). */
  const scopeParams = useCallback(() => {
    const p = new URLSearchParams();
    if (entityData.activeFilters.length) {
      p.set('filters', JSON.stringify(entityData.activeFilters));
      p.set('filterLogic', entityData.activeFilterLogic);
    }
    if ((entityData.search ?? '').length >= 2) p.set('search', entityData.search);
    return p;
  }, [entityData.activeFilters, entityData.activeFilterLogic, entityData.search]);

  // Save = show the real changes first (computed by the server), then write.
  const [pendingChange, setPendingChange] = useState<PendingChange | null>(null);
  const pendingResolver = useRef<((reason: string | null) => void) | null>(null);
  const resolvePendingChange = useCallback((reason: string | null) => {
    const r = pendingResolver.current;
    pendingResolver.current = null;
    setPendingChange(null);
    r?.(reason);
  }, []);

  const baseSave = entityData.saveRow;
  const saveRow = useCallback(async (row: JobRow) => {
    const isNew = Boolean((row as any).__tempId) || String((row as any)._id ?? '').startsWith('temp_');
    if (isNew) return baseSave(row);
    try {
      const res = await fetch('/api/jobs', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...normalizeRow(row), _preview: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSnackbar({ message: data?.error ? String(data.error) : 'Could not check the changes', type: 'error' });
        return;
      }
      if (!data.changes?.length) return baseSave(row); // nothing tracked changed
      const reason = await new Promise<string | null>((resolve) => {
        pendingResolver.current = resolve;
        setPendingChange({ row, changes: data.changes, requiresReason: !!data.requiresReason });
      });
      // Cancelled — nothing written. Throwing keeps the edit form open with the
      // user's edits instead of closing it as if they had been saved.
      if (reason === null) throw new Error('save-cancelled');
      return baseSave({ ...row, _reason: reason } as JobRow);
    } catch {
      setSnackbar({ message: 'Could not check the changes', type: 'error' });
    }
  }, [baseSave, setSnackbar]);

  const [verifyingIds, setVerifyingIds] = useState<string[]>([]);
  const verifyDailyRow = useCallback(async (row: JobRow) => {
    const id = getRowId(row);
    const rev = (row as any)._verify?.rev;
    if (!id || typeof rev !== 'number') return;
    setVerifyingIds((s) => [...s, id]);
    try {
      const res = await fetch('/api/jobs', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'daily', jobId: id, rev }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSnackbar({ message: data?.error ? String(data.error) : 'Could not verify', type: 'error' });
      } else {
        setSnackbar({ message: 'Daily verified', type: 'success' });
      }
      entityData.fetchPage(entityData.page);
    } finally {
      setVerifyingIds((s) => s.filter((x) => x !== id));
    }
  }, [entityData, setSnackbar]);

  const undoDailyRow = useCallback(async (row: JobRow) => {
    const id = getRowId(row);
    if (!id) return;
    setVerifyingIds((s) => [...s, id]);
    try {
      const res = await fetch('/api/jobs', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'undo-daily', jobId: id }),
      });
      const data = await res.json().catch(() => ({}));
      setSnackbar(res.ok
        ? { message: 'Daily verification removed', type: 'success' }
        : { message: data?.error ? String(data.error) : 'Could not undo', type: 'error' });
      entityData.fetchPage(entityData.page);
    } finally {
      setVerifyingIds((s) => s.filter((x) => x !== id));
    }
  }, [entityData, setSnackbar]);

  const loadVerificationSummary = useCallback(async () => {
    const p = scopeParams();
    p.set('vview', 'summary');
    const res = await fetch(`/api/jobs?${p.toString()}`);
    if (!res.ok) return null;
    return (await res.json()) as VerificationSummary;
  }, [scopeParams]);

  const bulkPreview = useCallback(async () => {
    const p = scopeParams();
    p.set('vview', 'bulk-preview');
    const res = await fetch(`/api/jobs?${p.toString()}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setSnackbar({ message: data?.error ? String(data.error) : 'Could not load eligible jobs', type: 'error' }); return null; }
    return data.candidates as Array<{ id: string; rev: number }>;
  }, [scopeParams, setSnackbar]);

  const bulkRun = useCallback(async (confirmed: Array<{ id: string; rev: number }>) => {
    const res = await fetch(`/api/jobs?${scopeParams().toString()}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'bulk-weekly', confirmed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setSnackbar({ message: data?.error ? String(data.error) : 'Bulk verification failed', type: 'error' }); return null; }
    entityData.fetchPage(entityData.page);
    return data;
  }, [scopeParams, setSnackbar, entityData]);

  const loadHistory = useCallback(async (jobId: string) => {
    const res = await fetch(`/api/jobs?historyFor=${encodeURIComponent(jobId)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setSnackbar({ message: data?.error ? String(data.error) : 'Could not load history', type: 'error' }); return null; }
    return data.events as any[];
  }, [setSnackbar]);

  // Computed admin/office names
  const adminNames = new Set((lookups.users ?? []).filter((u) => u.type === 'admin').map((u) => u.name));
  const officeNames = new Set((lookups.users ?? []).filter((u) => u.type === 'office').map((u) => u.name));

  return {
    // Spread all base entity data
    ...entityData,
    // Job-specific additions
    lookups,
    approvalIds,
    approvalIdsRef,
    confirmRow,
    adminNames,
    officeNames,
    saveRow,
    pendingChange,
    resolvePendingChange,
    verifyFilter,
    setVerifyFilter,
    verifyDailyRow,
    undoDailyRow,
    verifyingIds,
    loadVerificationSummary,
    bulkPreview,
    bulkRun,
    loadHistory,
    can,
  };
};
