import { NextRequest, NextResponse } from 'next/server';
import { MongoClient } from "mongodb";
import { getMongoClient } from "@/lib/mongo";
import { ServerTiming } from "@/lib/server-timing";
import { JobRow } from '../../../types/job';
import { ensureJobMirrorsFresh } from '@/lib/job-mirror';
import { SRC_FIELDS_STAGE } from '@/lib/report-source-match';

const DB_NAME = 'ag';
const COLLECTION_NAME = 'Job';

let cachedClient: MongoClient | null = null;

async function getClient(): Promise<MongoClient> {
    if (cachedClient) return cachedClient;
    const client = await getMongoClient();
    await client.connect();
    cachedClient = client;
    return client;
}

export async function GET(req: NextRequest) {
    try {
        await ensureJobMirrorsFresh().catch(() => {});
        const { searchParams } = new URL(req.url);
        const startDate = searchParams.get('startDate');
        const endDate = searchParams.get('endDate');

        const client = await getClient();
        const collection = client.db(DB_NAME).collection<JobRow>(COLLECTION_NAME);

        const matchStage: any = {};
        if (startDate || endDate) {
            // Range on the SOURCE-derived date (_srcDate, materialized by
            // SRC_FIELDS_STAGE below) rather than the stale jobDateNormalized
            // mirror, so externally-written jobs are never dropped. Same result
            // set as before on fresh data; missing/blank dates excluded either way.
            matchStage._srcDate = {};
            if (startDate) matchStage._srcDate.$gte = new Date(startDate);
            if (endDate) matchStage._srcDate.$lte = new Date(endDate);
        }

        // Helper for safe number conversion in aggregation
        const toNumber = (field: string) => ({
            $convert: { input: field, to: 'double', onError: 0, onNull: 0 },
        });

        const pipeline: any[] = [
            // Materialize _srcDate/_srcStatus from Job.date/Job.status first, so
            // the date match and every statusCanonical check below read the source
            // truth, not the drift-prone mirror fields.
            SRC_FIELDS_STAGE,
            { $match: matchStage },
            // Lookups
            {
                $lookup: {
                    from: 'Location',
                    localField: 'location',
                    foreignField: '_id',
                    as: 'locationData',
                },
            },
            {
                $unwind: {
                    path: '$locationData',
                    preserveNullAndEmptyArrays: true,
                },
            },
            // Provider profit %: resolve by _id first, else by name — two plain
            // (hash-join) lookups instead of a correlated per-document sub-pipeline.
            // DATA-QUALITY CORRECTION (owner-approved 2026-07-30): the old
            // correlated `$or [_id==p, name==p]` matched ALL 113 providers for the
            // 5 jobs whose `provider` is blank, so `$unwind` counted each of those
            // jobs 113× — inflating jobsByLocation/techStats/locationStats counts
            // and skewing avgTicket/closedPct. Resolving to a single provider doc
            // (or none) counts every job exactly once. Also removes the per-document
            // Provider scan that dominated latency.
            {
                $lookup: { from: 'Provider', localField: 'provider', foreignField: '_id', as: 'provById' },
            },
            {
                $lookup: { from: 'Provider', localField: 'provider', foreignField: 'name', as: 'provByName' },
            },
            {
                $addFields: {
                    providerData: {
                        $ifNull: [
                            { $arrayElemAt: ['$provById', 0] },
                            { $arrayElemAt: ['$provByName', 0] },
                        ],
                    },
                },
            },
            {
                $addFields: {
                    locationManagerProfit: toNumber('$locationData.managerProfitPercent'),
                    providerProfit: toNumber('$providerData.profitPercent'),

                    valPaidSum: {
                        $add: [
                            toNumber('$techPaidCash'),
                            toNumber('$totalPaidCard'),
                            toNumber('$totalPaidCompanyCheck'),
                            toNumber('$totalPaidFinance'),
                            toNumber('$totalPaidCompanyCash'),
                            toNumber('$lmCash'),
                            toNumber('$lmCheck'),
                        ],
                    },
                    // Payment fee — card 5% + finance 10% + companyCheck 10%.
                    // LM check is fee-free at the company level (owner rule
                    // 2026-09-08: the 10% is a private AM↔tech deduction shown
                    // only on the tech report, never a company fee).
                    valPaymentFee: {
                        $add: [
                            { $multiply: [toNumber('$totalPaidCard'), 0.05] },
                            { $multiply: [toNumber('$totalPaidFinance'), 0.1] },
                            { $multiply: [toNumber('$totalPaidCompanyCheck'), 0.1] }
                        ]
                    },
                    valParts: { $add: [toNumber('$techParts'), toNumber('$companyParts'), toNumber('$lmParts')] },
                    valTotalAmount: {
                        $cond: [
                            { $gt: [toNumber('$totalAmount'), 0] },
                            toNumber('$totalAmount'),
                            {
                                $add: [
                                    toNumber('$techPaidCash'),
                                    toNumber('$totalPaidCard'),
                                    toNumber('$totalPaidCompanyCheck'),
                                    toNumber('$totalPaidFinance'),
                                    toNumber('$totalPaidCompanyCash'),
                                    toNumber('$lmCash'),
                                    toNumber('$lmCheck'),
                                ]
                            }
                        ]
                    },
                    // Total parts cost on the job — tech parts + company parts
                    // + LM parts. The KPI label is "Parts" (all kinds).
                    valCompanyParts: { $add: [toNumber('$techParts'), toNumber('$companyParts'), toNumber('$lmParts')] }
                },
            },
            {
                $addFields: {
                    valTotalProfit: {
                        $subtract: [
                            { $subtract: ['$valPaidSum', '$valParts'] },
                            '$valPaymentFee'
                        ]
                    }
                }
            },
            {
                $facet: {
                    jobsByLocation: [
                        { $match: { location: { $nin: [null, ''] } } },
                        {
                            $group: {
                                _id: '$location',
                                count: { $sum: 1 },
                            },
                        },
                        { $sort: { count: -1 } },
                    ],
                    techStats: [
                        { $match: { tech: { $nin: [null, ''] } } },
                        {
                            $group: {
                                _id: '$tech',
                                count: { $sum: 1 },
                                // Match Balance Report's avgTicket: sum of
                                // totalProfit across non-X-close jobs, divided
                                // by assigned jobs minus OOA (X-close still in count).
                                sumProfitExclXClose: {
                                    $sum: {
                                        $cond: [{ $ne: ['$_srcStatus', 'X close'] }, '$valTotalProfit', 0]
                                    }
                                },
                                closedCount: {
                                    $sum: { $cond: [{ $eq: ['$_srcStatus', 'Closed'] }, 1, 0] }
                                },
                                // OOA (out of area) is shown but kept out of
                                // Avg Ticket and Closed % — owner 2026-12-20,
                                // same rule as the Statistics page.
                                ooaCount: {
                                    $sum: { $cond: [{ $eq: ['$_srcStatus', 'OOA'] }, 1, 0] }
                                }
                            },
                        },
                        {
                            $project: {
                                tech: '$_id',
                                avgTicket: { $cond: [{ $gt: [{ $subtract: ['$count', '$ooaCount'] }, 0] }, { $divide: ['$sumProfitExclXClose', { $subtract: ['$count', '$ooaCount'] }] }, 0] },
                                closedPct: { $cond: [{ $gt: [{ $subtract: ['$count', '$ooaCount'] }, 0] }, { $multiply: [{ $divide: ['$closedCount', { $subtract: ['$count', '$ooaCount'] }] }, 100] }, 0] },
                                count: 1,
                                ooaCount: 1
                            }
                        }
                    ],
                    locationStats: [
                        { $match: { location: { $nin: [null, ''] } } },
                        {
                            $group: {
                                _id: '$location',
                                count: { $sum: 1 },
                                // Match Balance Report's avgTicket: sum of
                                // totalProfit across non-X-close jobs, divided
                                // by assigned jobs minus OOA (X-close still in count).
                                sumProfitExclXClose: {
                                    $sum: {
                                        $cond: [{ $ne: ['$_srcStatus', 'X close'] }, '$valTotalProfit', 0]
                                    }
                                },
                                closedCount: {
                                    $sum: { $cond: [{ $eq: ['$_srcStatus', 'Closed'] }, 1, 0] }
                                },
                                // OOA (out of area) is shown but kept out of
                                // Avg Ticket and Closed % — owner 2026-12-20,
                                // same rule as the Statistics page.
                                ooaCount: {
                                    $sum: { $cond: [{ $eq: ['$_srcStatus', 'OOA'] }, 1, 0] }
                                }
                            },
                        },
                        {
                            $project: {
                                location: '$_id',
                                avgTicket: { $cond: [{ $gt: [{ $subtract: ['$count', '$ooaCount'] }, 0] }, { $divide: ['$sumProfitExclXClose', { $subtract: ['$count', '$ooaCount'] }] }, 0] },
                                closedPct: { $cond: [{ $gt: [{ $subtract: ['$count', '$ooaCount'] }, 0] }, { $multiply: [{ $divide: ['$closedCount', { $subtract: ['$count', '$ooaCount'] }] }, 100] }, 0] },
                                count: 1,
                                ooaCount: 1
                            }
                        }
                    ],
                    companyPenaltyLoss: [
                        { $match: { _srcStatus: 'X close', location: { $nin: [null, ''] } } },
                        {
                            $addFields: {
                                penaltyBase: '$valTotalProfit'
                            }
                        },
                        {
                            $group: {
                                _id: '$location',
                                totalPenaltyLoss: { $sum: { $divide: ['$penaltyBase', 4] } },
                                count: { $sum: 1 }
                            }
                        },
                        { $sort: { _id: 1 } }
                    ],
                    companyNetProfit: [
                        { $match: { _srcStatus: 'Closed', location: { $nin: [null, ''] } } },
                        {
                            $addFields: {
                                netProfitCalc: {
                                    $subtract: [
                                        {
                                            $subtract: [
                                                '$valTotalProfit',
                                                { $multiply: ['$valTotalProfit', { $divide: ['$locationManagerProfit', 100] }] }
                                            ]
                                        },
                                        { $multiply: ['$valTotalProfit', { $divide: ['$providerProfit', 100] }] }
                                    ]
                                }
                            }
                        },
                        {
                            $group: {
                                _id: '$location',
                                totalNetProfit: { $sum: '$netProfitCalc' },
                                count: { $sum: 1 }
                            }
                        },
                        { $sort: { _id: 1 } }
                    ],
                    totalCompanyParts: [
                        // Closed-only — parts on open / X-close jobs don't roll into this KPI.
                        { $match: { _srcStatus: 'Closed', location: { $nin: [null, ''] } } },
                        {
                            $group: {
                                _id: '$location',
                                totalParts: { $sum: '$valCompanyParts' },
                                count: { $sum: 1 }
                            }
                        },
                        { $sort: { _id: 1 } }
                    ],
                    // Card-fee margin: tech is charged 5%, processor takes 3%,
                    // so the company keeps 2% of every closed-job card payment.
                    cardFeeProfit: [
                        { $match: { _srcStatus: 'Closed' } },
                        {
                            $group: {
                                _id: null,
                                totalCardFeeProfit: { $sum: { $multiply: [toNumber('$totalPaidCard'), 0.02] } },
                                // Count of closed jobs that actually had card payment.
                                count: {
                                    $sum: {
                                        $cond: [{ $gt: [toNumber('$totalPaidCard'), 0] }, 1, 0]
                                    }
                                }
                            }
                        }
                    ],
                    // Finance fee margin: tech is charged 10%, processor takes
                    // 7.5%, so the company keeps 2.5% of every closed-job finance payment.
                    financeFeeProfit: [
                        { $match: { _srcStatus: 'Closed' } },
                        {
                            $group: {
                                _id: null,
                                totalFinanceFeeProfit: { $sum: { $multiply: [toNumber('$totalPaidFinance'), 0.025] } },
                                count: {
                                    $sum: {
                                        $cond: [{ $gt: [toNumber('$totalPaidFinance'), 0] }, 1, 0]
                                    }
                                }
                            }
                        }
                    ],
                    // Company check fee margin: tech is charged 10%, bank/handling
                    // takes 5%, so the company keeps 5% of every closed-job check payment.
                    checkFeeProfit: [
                        { $match: { _srcStatus: 'Closed' } },
                        {
                            $group: {
                                _id: null,
                                totalCheckFeeProfit: { $sum: { $multiply: [toNumber('$totalPaidCompanyCheck'), 0.05] } },
                                count: {
                                    $sum: {
                                        $cond: [{ $gt: [toNumber('$totalPaidCompanyCheck'), 0] }, 1, 0]
                                    }
                                }
                            }
                        }
                    ],
                    totalSales: [
                        { $match: { _srcStatus: 'Closed' } },
                        {
                            $group: {
                                _id: null,
                                totalSales: { $sum: '$valTotalAmount' },
                                count: { $sum: 1 }
                            }
                        }
                    ],
                    // Operational profit per the spec (locked 2026-06-01):
                    //   totalSales − all payment fees − all parts
                    // Closed-only. Equivalent to sum(valTotalAmount − valPaymentFee − valParts).
                    totalProfit: [
                        { $match: { _srcStatus: 'Closed' } },
                        {
                            $group: {
                                _id: null,
                                totalProfit: { $sum: { $subtract: [
                                    { $subtract: ['$valTotalAmount', '$valPaymentFee'] },
                                    '$valParts'
                                ] } },
                                totalFees: { $sum: '$valPaymentFee' },
                                count: { $sum: 1 }
                            }
                        }
                    ]
                },
            },
        ];

        const timing = new ServerTiming();
        timing.start('db');
        const [result] = await collection.aggregate(pipeline).toArray();
        timing.end('db', 'home-stats aggregate');

        return timing.apply(NextResponse.json(result || {}));
    } catch (err) {
        console.error('GET /api/home-stats error', err);
        return NextResponse.json({ error: 'Failed to load home stats' }, { status: 500 });
    }
}
