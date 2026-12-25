import { NextRequest, NextResponse } from 'next/server';
import { MongoClient, Db, Collection, ObjectId } from "mongodb";
import { getMongoClient } from "@/lib/mongo";
import { canonicalStatus } from "@/lib/status-canonical";
import { combineFilterParts, isRangeOperator, type FilterPart } from "@/lib/filter-combine";
import type { JobRow } from '../../../types/job';
import { readSession, hasPermission, type RbacSession } from "@/lib/rbac";
import {
    ADVANCING_GROUPS, VERIFY_FILTERS, changedGroupFilter, deriveVerify, missingVerifyPermission,
    type ChangeGroup, type VerifyFilterKey,
} from "@/lib/job-revision";
import {
    bulkWeeklyCandidates, bulkWeeklyVerify, jobCtx, jobHistory, reconcileScope, setWeekly,
    stripProtected, trackedDelete, trackedInsert, trackedUpdate, unverifyDaily, verifyDaily, type Actor,
} from "@/lib/job-revision-server";

const DB_NAME = 'ag';
const COLLECTION_NAME = 'Job';

let cachedClient: MongoClient | null = null;

type FilterRule = {
    field?: keyof JobRow | string;
    value?: unknown;
};

const numberFields = new Set<keyof JobRow>([
    'totalAmount',
    'techPaidCash',
    'totalPaidCard',
    'totalPaidCompanyCheck',
    'totalPaidFinance',
    'totalPaidCompanyCash',
    'techParts',
    'companyParts',
    'lmParts',
    'lmCash',
    'lmCheck',
    'tipsCard',
    'tipsFinance',
    'tipsCompanyCash',
    'tipsCheck',
]);

const booleanFields = new Set<keyof JobRow>(['needTracking']);
const dateFields = new Set<keyof JobRow>(['date']);

async function connectToDatabase(): Promise<{ client: MongoClient; db: Db; collection: Collection<JobRow> }> {
    if (cachedClient) {
        const db = cachedClient.db(DB_NAME);
        const collection = db.collection<JobRow>(COLLECTION_NAME);
        return { client: cachedClient, db, collection };
    }

    const client = await getMongoClient();
    await client.connect();
    cachedClient = client;

    const db = client.db(DB_NAME);
    const collection = db.collection<JobRow>(COLLECTION_NAME);

    return { client, db, collection };
}

function convertFilterValue(field: string, value: unknown) {
    // Skip empty values across every type — without this guard, an empty
    // currency input would coerce via Number('') === 0 and silently apply a
    // `field = 0` filter; an empty boolean falls through to `false` and
    // hides every "Yes" row. Empty = "no filter," not "= 0 / = false".
    // Date-range JSON ('{"start":"...","end":"..."}') is intentionally NOT
    // pre-checked here — the GET handler parses it before calling this.
    if (value === undefined || value === null || value === '') return undefined;

    if (booleanFields.has(field as keyof JobRow)) {
        return value === true || value === 'true' || value === '1';
    }

    if (numberFields.has(field as keyof JobRow)) {
        const num = typeof value === 'number' ? value : Number(value);
        return Number.isNaN(num) ? undefined : num;
    }

    if (dateFields.has(field as keyof JobRow)) {
        return String(value).slice(0, 10);
    }

    return value;
}

const dateVariants = (raw: unknown): string[] => {
    const val = typeof raw === 'string' ? raw.trim() : '';
    if (!val) return [];
    const normalized = val.slice(0, 10);
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) {
        return [normalized];
    }
    const yyyy = parsed.getFullYear();
    const m = parsed.getMonth() + 1;
    const d = parsed.getDate();
    const mm = String(m).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    const iso = `${yyyy}-${mm}-${dd}`;
    const mdyyyy = `${m}/${d}/${yyyy}`;
    const mmdyyyy = `${mm}/${dd}/${yyyy}`;
    return Array.from(new Set([normalized, iso, mdyyyy, mmdyyyy].filter(Boolean)));
};

function normalizeApprovals(input: unknown): string[] {
    if (Array.isArray(input)) {
        return Array.from(
            new Set(
                input
                    .map((v) => (typeof v === 'string' ? v : String(v)))
                    .map((v) => v.trim())
                    .filter(Boolean)
            )
        );
    }

    if (typeof input === 'string') {
        return Array.from(
            new Set(
                input
                    .split(',')
                    .map((v) => v.trim())
                    .filter(Boolean)
            )
        );
    }

    return [];
}

/* ── Job verification + change tracking (owner spec 2026-12-25) ──────────
   Every write below goes through lib/job-revision-server, which records the
   real field changes, advances the revision and keeps the history. The
   client never sees or sends `_v`; it gets a derived `_verify` per row. */

const actorOf = (s: RbacSession): Actor => ({ userId: s.userId ?? null, name: s.name });

/** A row as the table receives it: tracking metadata replaced by its meaning. */
function toClientRow(r: any) {
    const { _v, ...rest } = r ?? {};
    return {
        ...rest,
        approvals: normalizeApprovals(rest.approvals),
        _id: rest._id?.toString(),
        _verify: deriveVerify(r ?? {}),
    };
}

/** Verification filters from the query string (?verify=…&vchanged=…). */
function verifyExtras(searchParams: URLSearchParams): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const key = searchParams.get('verify') as VerifyFilterKey | null;
    if (key && key in VERIFY_FILTERS) out.push(VERIFY_FILTERS[key]);
    const g = searchParams.get('vchanged') as ChangeGroup | null;
    if (g && (ADVANCING_GROUPS as readonly string[]).includes(g)) out.push(changedGroupFilter(g));
    return out;
}

/** The verification cards (spec §9) over the whole filtered set, not a page. */
async function verificationSummary(collection: Collection<JobRow>, scope: Record<string, unknown>, canBulk: boolean) {
    const ctx = await jobCtx();
    // Record any outside changes first so the counts are true.
    const reconciled = await reconcileScope(ctx, scope);
    const count = (extra?: Record<string, unknown>) =>
        collection.countDocuments((extra ? { $and: [scope, extra] } : scope) as any);
    const [total, dailyCurrent, neverDaily, dailyStale, weeklyCurrent, weeklyStale, remaining, corrected] = await Promise.all([
        count(), count(VERIFY_FILTERS.daily_current), count(VERIFY_FILTERS.never_daily), count(VERIFY_FILTERS.daily_stale),
        count(VERIFY_FILTERS.weekly_current), count(VERIFY_FILTERS.weekly_stale), count(VERIFY_FILTERS.remaining_weekly),
        count(VERIFY_FILTERS.corrected),
    ]);
    const changedBy: Record<string, number> = {};
    await Promise.all(ADVANCING_GROUPS.map(async (g) => { changedBy[g] = await count(changedGroupFilter(g)); }));
    const bulkEligible = canBulk ? (await bulkWeeklyCandidates(ctx, scope)).length : null;
    return { total, dailyCurrent, neverDaily, dailyStale, weeklyCurrent, weeklyStale, remaining, corrected, changedBy, bulkEligible, reconciled };
}

/** The table's filters (date range, tech, rules, search) as a Mongo query.
 *  Shared by the list, the verification summary and bulk verification, so
 *  all three always see exactly the same jobs. */
function buildJobFilters(searchParams: URLSearchParams) {
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const tech = searchParams.get('tech');
    const filtersRaw = searchParams.get('filters');
    const search = (searchParams.get('search') ?? '').trim();
    const limitFirst50Param = searchParams.get('limitFirst50') === 'true';
    const parsedFilters: FilterRule[] = [];
    if (filtersRaw) {
        try {
            const maybe = JSON.parse(filtersRaw);
            if (Array.isArray(maybe)) {
                maybe.forEach((f) => parsedFilters.push(f as FilterRule));
            }
        } catch (err) {
            console.error('Failed to parse filters query param', err);
        }
    }
    const isSearching = search.length >= 2;
    const filterQuery: Record<string, any> = {};
    // Search always narrows; filter rules combine per combineFilterParts.
    const searchConditions: Record<string, any>[] = [];
    const filterParts: FilterPart[] = [];
    const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (startDate || endDate) {
        const range: any = {};
        if (startDate) range.$gte = startDate;
        if (endDate) range.$lte = endDate;
        if (Object.keys(range).length) {
            filterQuery.date = range;
        }
    }

    if (tech) {
        filterQuery.tech = tech;
    }


    // Global Search Logic
    if (isSearching) {
        const searchRegex = { $regex: escapeRegex(search), $options: 'i' };
        const searchableFields = [
            'tech', 'status', 'address', 'location', 'provider', 'clientName', 'clientPhoneNumber', 'notes', '_id'
        ];
        searchConditions.push({
            $or: searchableFields.map(field => ({ [field]: searchRegex }))
        });
    }

    parsedFilters.forEach((rule) => {
        const field = (rule.field ?? '').toString().trim();
        if (!field) return;
        const converted = convertFilterValue(field, rule.value);
        if (converted === undefined) return;

        let condition: any = null;
        let isRange = false;
        const operator = (rule as any).operator ?? 'contains';

        // Numeric fields: legacy Mongo data is mixed-type — some rows
        // store currency as Number, others as String ("5"). Plain
        // {field: {$gt: 0}} silently skips string rows because Mongo
        // doesn't cross-coerce in comparison ops. Wrap in $expr +
        // $convert to match the same pattern used by stats / home-stats
        // aggregations. This is why the user saw 0 results for the
        // perfectly valid "Paid Company Check > 0 AND LM Parts > 0".
        if (numberFields.has(field as keyof JobRow)) {
            const mongoOp = ['gt', 'lt', 'gte', 'lte'].includes(operator) ? `$${operator}` : '$eq';
            filterParts.push({
                field,
                range: isRangeOperator(operator),
                condition: {
                    $expr: {
                        [mongoOp]: [
                            { $convert: { input: `$${field}`, to: 'double', onError: 0, onNull: 0 } },
                            converted,
                        ],
                    },
                },
            });
            return;
        }

        if (dateFields.has(field as keyof JobRow)) {
            // Check if value is a date range (JSON string with start/end)
            let dateRangeObj: any = null;
            if (typeof rule.value === 'string' && rule.value.includes('{')) {
                try {
                    dateRangeObj = JSON.parse(rule.value);
                } catch {
                    // Not JSON, treat as single date
                }
            }

            if (dateRangeObj && (dateRangeObj.start || dateRangeObj.end)) {
                // Handle date range
                const rangeCondition: any = {};
                if (dateRangeObj.start) {
                    rangeCondition.$gte = dateRangeObj.start;
                }
                if (dateRangeObj.end) {
                    rangeCondition.$lte = dateRangeObj.end;
                }
                condition = rangeCondition;
                isRange = true;
            } else if (converted === '') {
                condition = { $in: ['', null] };
            } else {
                // Single date - use variants for matching
                const variants = dateVariants(rule.value);
                if (variants.length) {
                    condition = { $in: variants };
                }
            }
        } else if (converted === '') {
            condition = { $in: ['', null] };
        } else if (field === '_id') {
            const valStr = String(converted);
            // For equals operator, try ObjectId first, then fallback to string
            if (operator === 'equals') {
                if (ObjectId.isValid(valStr)) {
                    condition = new ObjectId(valStr);
                } else {
                    condition = valStr;
                }
            } else {
                // For contains/startsWith/endsWith, treat as string
                const esc = escapeRegex(valStr);
                let pat = esc;
                if (operator === 'startsWith') pat = `^${esc}`;
                if (operator === 'endsWith') pat = `${esc}$`;
                condition = { $regex: pat, $options: 'i' };
            }
        } else if (operator === 'contains' || operator === 'startsWith' || operator === 'endsWith') {
            if (numberFields.has(field as keyof JobRow) || booleanFields.has(field as keyof JobRow)) {
                condition = { $eq: converted };
            } else {
                const s = String(converted);
                const esc = escapeRegex(s);
                let pat = esc;
                if (operator === 'startsWith') pat = `^${esc}`;
                if (operator === 'endsWith') pat = `${esc}$`;
                condition = { $regex: pat, $options: 'i' };
            }
        } else if (operator === 'equals') {
            condition = { $eq: converted };
        } else if (['gt', 'lt', 'gte', 'lte'].includes(operator)) {
            condition = { [`$${operator}`]: converted };
            isRange = true;
        } else {
            // Default fallback
            if (!numberFields.has(field as keyof JobRow) && !booleanFields.has(field as keyof JobRow)) {
                const escapedValue = escapeRegex(String(converted));
                condition = { $regex: escapedValue, $options: 'i' };
            } else {
                condition = { $eq: converted };
            }
        }

        if (condition) {
            filterParts.push({ field, range: isRange, condition: { [field]: condition } });
        }
    });

    const filterConditions: Record<string, any>[] = [
        ...searchConditions,
        ...combineFilterParts(filterParts, searchParams.get('filterLogic')),
    ];
    return { filterQuery, filterConditions, escapeRegex };
}

export async function GET(req: NextRequest) {
    try {
        const { searchParams } = new URL(req.url);
        const page = parseInt(searchParams.get('page') ?? '1', 10);
        const pageSize = parseInt(searchParams.get('pageSize') ?? '50', 10);
        const sortBy = (searchParams.get('sortBy') ?? '').trim();
        const sortDirParam = (searchParams.get('sortDir') ?? 'asc').toLowerCase();
        const sortDir = sortDirParam === 'desc' ? -1 : 1;
        const startDate = searchParams.get('startDate');
        const endDate = searchParams.get('endDate');
        const tech = searchParams.get('tech');
        const filtersRaw = searchParams.get('filters');
        const search = (searchParams.get('search') ?? '').trim();
        const limitFirst50Param = searchParams.get('limitFirst50') === 'true';
        const parsedFilters: FilterRule[] = [];
        if (filtersRaw) {
            try {
                const maybe = JSON.parse(filtersRaw);
                if (Array.isArray(maybe)) {
                    maybe.forEach((f) => parsedFilters.push(f as FilterRule));
                }
            } catch (err) {
                console.error('Failed to parse filters query param', err);
            }
        }
        const isSearching = search.length >= 2;
        // Filtered and searched results page like everything else; only an
        // explicit limitFirst50=true caps them at the first 50.
        const limitFirst50 = limitFirst50Param;
        const fetchAll = searchParams.get('fetchAll') === 'true';
        const sortableFields = new Set([
            'tech',
            'status',
            'date',
            'address',
            'location',
            'totalAmount',
            'techPaidCash',
            'totalPaidCard',
            'totalPaidCompanyCheck',
            'totalPaidFinance',
            'totalPaidCompanyCash',
            'techParts',
            'companyParts',
            'lmParts',
            'lmCash',
            'lmCheck',
            'provider',
            'tipsCard',
            'tipsFinance',
            'tipsCompanyCash',
            'tipsCheck',
            'clientName',
            'clientPhoneNumber',
            'notes',
            'needTracking',
        ]);
        const applySort = sortBy && sortableFields.has(sortBy);

        const safePage = Number.isNaN(page) || page < 1 ? 1 : page;
        const safePageSize = Number.isNaN(pageSize) || pageSize < 1 ? 50 : pageSize;

        const { collection } = await connectToDatabase();

        const { filterQuery, filterConditions, escapeRegex } = buildJobFilters(searchParams);


        if (fetchAll) {
            const pipeline: any[] = [
                {
                    $addFields: {
                        dateParsed: {
                            $dateFromString: { dateString: '$date', onError: null, onNull: null },
                        },
                    },
                },
            ];

            const matchStage: any = {};
            if (startDate || endDate) {
                const range: any = {};
                if (startDate) range.$gte = new Date(startDate);
                if (endDate) range.$lte = new Date(endDate);
                matchStage.dateParsed = { ...(range.$gte ? { $gte: range.$gte } : {}), ...(range.$lte ? { $lte: range.$lte } : {}) };
            }

            if (tech) {
                const regex = new RegExp(`^${escapeRegex(tech)}$`, 'i');
                matchStage.$and = [
                    ...(matchStage.$and || []),
                    { $or: [{ tech }, { tech: { $regex: regex } }] },
                ];
            }

            const nonDateFilters: Record<string, any> = { ...filterQuery };
            delete nonDateFilters.date;
            Object.assign(matchStage, nonDateFilters);
            if (typeof filterQuery.date === 'string') {
                matchStage.date = filterQuery.date;
            }

            if (filterConditions.length) {
                matchStage.$and = [...(matchStage.$and || []), ...filterConditions];
            }
            const vx = verifyExtras(searchParams);
            if (vx.length) matchStage.$and = [...(matchStage.$and || []), ...vx];

            if (Object.keys(matchStage).length) {
                pipeline.push({ $match: matchStage });
            }

            pipeline.push({ $sort: { dateParsed: -1, _id: -1 } });

            const rowsRaw = await collection.aggregate(pipeline).toArray();
            const rows = rowsRaw.map(toClientRow);

            return NextResponse.json({
                rows,
                total: rows.length,
                page: 1,
                pageSize: rows.length,
            });
        }

        const matchQuery: any = { ...filterQuery };
        if (filterConditions.length > 0) {
            matchQuery.$and = filterConditions;
        }

        // Verification views (spec §6, §9, §10).
        const historyFor = searchParams.get('historyFor');
        const vview = searchParams.get('vview');
        if (historyFor || vview) {
            const session = await readSession();
            if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
            if (historyFor) {
                const missing = session.active ? missingVerifyPermission(session.permissions, 'history') : 'crm:jobs:history';
                if (missing) return NextResponse.json({ error: 'Forbidden', required_permission: missing }, { status: 403 });
                return NextResponse.json({ events: await jobHistory(await jobCtx(), historyFor) });
            }
            if (vview === 'summary') {
                const canBulk = session.active && !missingVerifyPermission(session.permissions, 'bulk-weekly');
                return NextResponse.json(await verificationSummary(collection, matchQuery, canBulk));
            }
            if (vview === 'bulk-preview') {
                const missing = session.active ? missingVerifyPermission(session.permissions, 'bulk-weekly') : 'crm:jobs:verify_bulk';
                if (missing) return NextResponse.json({ error: 'Forbidden', required_permission: missing }, { status: 403 });
                return NextResponse.json({ candidates: await bulkWeeklyCandidates(await jobCtx(), matchQuery) });
            }
        }
        const vx = verifyExtras(searchParams);
        if (vx.length) matchQuery.$and = [...(matchQuery.$and || []), ...vx];

        const pageSizeToUse = limitFirst50 ? 50 : safePageSize;
        const total = await collection.countDocuments(matchQuery);
        const skip = limitFirst50 ? 0 : (safePage - 1) * pageSizeToUse;

        // Use aggregation for proper date sorting
        const sortByDate = applySort && sortBy === 'date';

        let rowsRaw: any[];
        if (sortByDate) {
            // Sort chronologically on the ISO `date` string directly — it sorts
            // lexicographically == chronologically, uses the {date:1} index (no
            // per-doc $dateFromString / in-memory sort), and covers every job
            // (including ones created before jobDateNormalized was backfilled).
            const pipeline: any[] = [
                { $match: matchQuery },
                { $sort: { date: sortDir, _id: sortDir } },
            ];
            if (!limitFirst50) {
                pipeline.push({ $skip: skip });
            }
            pipeline.push({ $limit: pageSizeToUse });
            rowsRaw = await collection.aggregate(pipeline).toArray();
        } else {
            let cursor = collection.find(matchQuery);
            if (applySort) {
                cursor = cursor.sort({ [sortBy]: sortDir });
            } else {
                // Default: sort by _id descending (newest first)
                cursor = cursor.sort({ _id: -1 });
            }
            if (!limitFirst50) {
                cursor = cursor.skip(skip);
            }
            rowsRaw = await cursor.limit(pageSizeToUse).toArray();
        }


        // convert ObjectId to string for client
        const rows = rowsRaw.map(toClientRow);

        return NextResponse.json({
            rows,
            total,
            page: limitFirst50 ? 1 : safePage,
            pageSize: pageSizeToUse,
            limited: limitFirst50 && total > pageSizeToUse,
        });
    } catch (error) {
        console.error('Database error:', error);
        return NextResponse.json(
            { error: 'Failed to fetch jobs' },
            { status: 500 }
        );
    }
}

/** Derive the normalized Date from a `date` string, matching the stored
 *  jobDateNormalized (backfilled with the same date-only semantics). Returns
 *  null for missing/blank/unparseable so index-scoped reads stay correct. */
function normalizeJobDate(raw: unknown): Date | null {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s) return null;
    const d = new Date(s.slice(0, 10)); // 'YYYY-MM-DD' -> UTC midnight (same as $dateFromString)
    return Number.isNaN(d.getTime()) ? null : d;
}

export async function PUT(req: NextRequest) {
    try {
        const session = await readSession();
        if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await req.json();
        const id = body._id || body.id;
        if (!id) {
            return NextResponse.json({ error: 'Missing _id in request body' }, { status: 400 });
        }
        const reason = typeof body._reason === 'string' ? body._reason : null;
        const preview = body._preview === true;
        const expectedRev = typeof body._verify?.rev === 'number' ? body._verify.rev
            : typeof body._expectedRev === 'number' ? body._expectedRev : null;

        // Never trust verification metadata from the browser.
        const update: Record<string, unknown> = stripProtected(body);
        delete update._expectedRev;
        // Keep the normalized date in sync whenever `date` is part of the edit.
        if ('date' in body) {
            update.jobDateNormalized = normalizeJobDate(body.date);
        }
        // Keep the canonical status in sync whenever `status` is part of the edit.
        if ('status' in body) {
            update.statusCanonical = canonicalStatus(body.status);
        }

        const { collection } = await connectToDatabase();
        const filter =
            typeof id === 'string' && ObjectId.isValid(id)
                ? { _id: new ObjectId(id) }
                : { _id: id };
        const current = await collection.findOne(filter as any);
        if (!current) return NextResponse.json({ error: 'Document not found' }, { status: 404 });

        // The V (approvals) is the weekly verification. Its list may only gain or
        // lose the signed-in reviewer's OWN name — exactly what the V button
        // always did — and only with "Approve jobs".
        let weekly: boolean | null = null;
        if (update.approvals !== undefined) {
            const next = normalizeApprovals(update.approvals);
            const prev = normalizeApprovals((current as any).approvals);
            delete update.approvals;
            const added = next.filter((n) => !prev.includes(n));
            const removed = prev.filter((n) => !next.includes(n));
            if (added.length || removed.length) {
                if (!hasPermission(session, 'crm:jobs:approve')) {
                    return NextResponse.json({ error: 'Forbidden', required_permission: 'crm:jobs:approve' }, { status: 403 });
                }
                const others = [...added, ...removed].filter((n) => n !== session.name);
                if (others.length) {
                    return NextResponse.json({ error: 'You can only add or remove your own approval.' }, { status: 403 });
                }
                weekly = added.length > 0;
            }
        }

        const ctx = await jobCtx();
        const r = await trackedUpdate(ctx, {
            jobId: String((current as any)._id), set: update, actor: actorOf(session), source: 'crm-ui',
            reason, preview, requireReasonIfVerified: true,
        });
        if (!r.ok) {
            const status = r.code === 'not_found' ? 404 : r.code === 'reason_required' ? 422 : 409;
            return NextResponse.json({ error: r.error, code: r.code, changes: r.changes ?? [] }, { status });
        }
        if (r.preview) {
            return NextResponse.json({ preview: true, changes: r.changes, requiresReason: r.requiresReason, rev: r.rev });
        }
        let doc: any = r.doc;
        if (weekly !== null) {
            // The V attaches to the revision the reviewer saw; a job that moved
            // since is refused, not approved stale.
            const w = await setWeekly(ctx, {
                jobId: String((current as any)._id), on: weekly, actor: actorOf(session),
                expectedRev: r.changes.some((c) => c.advances) ? r.rev : expectedRev,
            });
            if (!w.ok) return NextResponse.json({ error: w.error, code: w.code }, { status: w.code === 'not_found' ? 404 : 409 });
            doc = await collection.findOne({ _id: (current as any)._id } as any);
        }

        return NextResponse.json({ updated: toClientRow(doc), changes: r.changes });
    } catch (err) {
        console.error('PUT /api/jobs error', err);
        return NextResponse.json({ error: 'Failed to update job' }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    try {
        const session = await readSession();
        if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await req.json();
        const doc: Record<string, unknown> = {
            ...stripProtected(body),
            approvals: normalizeApprovals((body as any).approvals),
        };
        if (body._id !== undefined && body._id !== null && body._id !== '') doc._id = body._id;
        // Populate the normalized date on create (only when a valid date exists,
        // matching the backfill which left missing-date docs without the field).
        const normalized = normalizeJobDate(doc.date);
        if (normalized) doc.jobDateNormalized = normalized;
        // Populate the canonical status on create (when a status is present).
        if (typeof doc.status === 'string' && doc.status.trim()) doc.statusCanonical = canonicalStatus(doc.status);

        const created = await trackedInsert(await jobCtx(), doc, actorOf(session), 'crm-ui-create');
        return NextResponse.json({ created: toClientRow(created) }, { status: 201 });
    } catch (err) {
        console.error('POST /api/jobs error', err);
        return NextResponse.json({ error: 'Failed to create job' }, { status: 500 });
    }
}

export async function DELETE(req: NextRequest) {
    try {
        const session = await readSession();
        if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const { searchParams } = new URL(req.url);
        const id = searchParams.get('id');
        if (!id) {
            return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
        }
        // The history keeps a record of the deleted job.
        const ok = await trackedDelete(await jobCtx(), id, actorOf(session), 'crm-ui-delete');
        if (!ok) {
            return NextResponse.json({ error: 'Document not found' }, { status: 404 });
        }
        return NextResponse.json({ deleted: true });
    } catch (err) {
        console.error('DELETE /api/jobs error', err);
        return NextResponse.json({ error: 'Failed to delete job' }, { status: 500 });
    }
}

/**
 * Verification actions (spec §2, §10). Authorization is checked here, never
 * only by hiding buttons:
 *   { action: "daily",  jobId, rev }        crm:jobs:verify_daily
 *   { action: "undo-daily", jobId }         crm:jobs:verify_daily
 *   { action: "weekly", jobId, rev, on }    crm:jobs:approve   (the V)
 *   { action: "bulk-weekly", confirmed }    crm:jobs:verify_bulk + crm:jobs:approve
 *       with the table's filters in the query string; every job is re-checked.
 */
export async function PATCH(req: NextRequest) {
    try {
        const session = await readSession();
        if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await req.json().catch(() => ({}));
        const ctx = await jobCtx();
        const deny = (perm: string) => NextResponse.json({ error: 'Forbidden', required_permission: perm }, { status: 403 });
        const action = body.action as string;
        if (action === 'daily' || action === 'undo-daily' || action === 'weekly' || action === 'bulk-weekly') {
            const missing = session.active ? missingVerifyPermission(session.permissions, action === 'undo-daily' ? 'daily' : action) : 'account disabled';
            if (missing) return deny(missing);
        }

        if (body.action === 'daily') {
            if (!body.jobId || typeof body.rev !== 'number') return NextResponse.json({ error: 'jobId and rev are required' }, { status: 400 });
            const r = await verifyDaily(ctx, String(body.jobId), body.rev, actorOf(session));
            if (!r.ok) return NextResponse.json(r, { status: r.code === 'not_found' ? 404 : 409 });
            return NextResponse.json(r);
        }
        if (body.action === 'undo-daily') {
            if (!body.jobId) return NextResponse.json({ error: 'jobId is required' }, { status: 400 });
            const r = await unverifyDaily(ctx, String(body.jobId), actorOf(session));
            if (!r.ok) return NextResponse.json(r, { status: r.code === 'not_found' ? 404 : 409 });
            return NextResponse.json(r);
        }
        if (body.action === 'weekly') {
            if (!body.jobId) return NextResponse.json({ error: 'jobId is required' }, { status: 400 });
            const on = body.on !== false;
            if (on && typeof body.rev !== 'number') return NextResponse.json({ error: 'rev is required' }, { status: 400 });
            const r = await setWeekly(ctx, { jobId: String(body.jobId), on, actor: actorOf(session), expectedRev: on ? body.rev : null });
            if (!r.ok) return NextResponse.json(r, { status: r.code === 'not_found' ? 404 : 409 });
            return NextResponse.json(r);
        }
        if (body.action === 'bulk-weekly') {
            const confirmed = Array.isArray(body.confirmed)
                ? body.confirmed.filter((c: any) => c && typeof c.id === 'string' && typeof c.rev === 'number').slice(0, 5000)
                : [];
            if (!confirmed.length) return NextResponse.json({ error: 'Nothing to verify' }, { status: 400 });
            const { searchParams } = new URL(req.url);
            const { filterQuery, filterConditions } = buildJobFilters(searchParams);
            const scope: any = { ...filterQuery };
            if (filterConditions.length) scope.$and = filterConditions;
            const summary = await bulkWeeklyVerify(ctx, { scope, confirmed, actor: actorOf(session) });
            return NextResponse.json({ ok: true, ...summary });
        }
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    } catch (err) {
        console.error('PATCH /api/jobs error', err);
        return NextResponse.json({ error: 'Failed to verify' }, { status: 500 });
    }
}
