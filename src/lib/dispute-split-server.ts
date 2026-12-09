import "server-only";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/finance-db";
import { collectedOf, isSplitSibling } from "@/lib/dispute-split";
import type { JobRow } from "@/types/job";

// Database side of split jobs (see lib/dispute-split for the rules).

type JobDoc = Partial<JobRow> & { _id: unknown };

const PROJECTION = {
  date: 1, tech: 1, provider: 1, address: 1, status: 1, location: 1,
  totalAmount: 1, totalPaidCard: 1, totalPaidCompanyCheck: 1, totalPaidFinance: 1,
  totalPaidCompanyCash: 1, techPaidCash: 1, lmCash: 1, lmCheck: 1,
  tipsCard: 1, tipsFinance: 1, tipsCompanyCash: 1, tipsCheck: 1,
  techParts: 1, companyParts: 1, lmParts: 1,
} as const;

export interface SplitSibling {
  jobId: string;
  provider: string | null;
  collected: number;
  address: string | null;
  status: string | null;
}

const idOr = (ids: string[]) => {
  const or: Record<string, unknown>[] = [{ _id: { $in: ids } }];
  const objIds = ids.filter((id) => /^[0-9a-fA-F]{24}$/.test(id)).map((id) => new ObjectId(id));
  if (objIds.length) or.push({ _id: { $in: objIds } });
  return { $or: or };
};

/** Jobs by id, keyed by the string id. */
export async function loadSplitJobs(ids: string[]): Promise<Map<string, JobDoc>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const db = await getDb();
  const rows = await db.collection("Job").find(idOr(uniq) as never).project(PROJECTION).toArray() as JobDoc[];
  return new Map(rows.map((r) => [String(r._id), r]));
}

/**
 * For each job, the other halves of a possible split. Batched: one query for
 * the jobs, one for every same-day same-tech job across all of them.
 */
export async function findSplitSiblings(jobIds: string[]): Promise<Map<string, SplitSibling[]>> {
  const out = new Map<string, SplitSibling[]>();
  const jobs = await loadSplitJobs(jobIds);
  if (!jobs.size) return out;

  const dates = [...new Set([...jobs.values()].map((j) => j.date).filter(Boolean))] as string[];
  const techs = [...new Set([...jobs.values()].map((j) => j.tech).filter(Boolean))] as string[];
  if (!dates.length || !techs.length) return out;

  const db = await getDb();
  const pool = await db.collection("Job")
    .find({ date: { $in: dates }, tech: { $in: techs } } as never)
    .project(PROJECTION)
    .toArray() as JobDoc[];

  for (const [id, job] of jobs) {
    const sibs = pool.filter((o) => isSplitSibling(job, o)).map((o) => ({
      jobId: String(o._id),
      provider: (o.provider as string | undefined) ?? null,
      collected: collectedOf(o),
      address: (o.address as string | undefined) ?? null,
      status: (o.status as string | undefined) ?? null,
    }));
    if (sibs.length) out.set(id, sibs);
  }
  return out;
}
