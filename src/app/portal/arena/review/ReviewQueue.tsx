"use client";

// Data review (owner request 2026-12-01: "make it easier"): tabs by type, short
// cards with the jobs, and one-click answers. The answer's own words are saved as
// the reason (an optional note is appended), so every decision is still explicit,
// attributed and audited; the server rules are unchanged (owner confirmation for
// decisions that need it). Nothing here edits CRM data; the office fixes real
// duplicates in the CRM itself.
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  DisplayNameCaseData, DuplicateCaseData, IdentityCaseData, NonCompetitorCategory, Readiness, Resolution,
  ReviewCaseDoc, ReviewEventDoc, ReviewKind,
} from "@/lib/arena/review";
import { api, dollars, weekLabel, when } from "../arena-ui";
import CopyMessageBox from "../CopyMessageBox";
import { buildReviewMessage, type ReviewJobView, type ReviewMessageCase, type ReviewMessageLang } from "@/lib/arena/review-message";

interface Person { id: string; name: string; crmNames: string[] }
interface Me { userId: string; isOwner: boolean; canReview: boolean }
type Match = "phone" | "address" | "invoice";
interface Extra { jobInfo: Record<string, ReviewJobView>; matchedOn: Record<string, Match[]>; identityJobs: Record<string, ReviewJobView[]> }
type Tab = "duplicate_group" | "identity_name" | "display_name" | "pending" | "done";

const MATCH_LABEL: Record<Match, string> = { phone: "same customer phone", address: "same address", invoice: "same invoice number" };
const CATEGORY_LABEL: Record<NonCompetitorCategory, string> = {
  location_pool: "Location pool", subcontractor: "Subcontractor", not_a_person: "Not a person (test, system)",
  former_technician: "Former technician", other: "Other",
};
const ANSWER = {
  same: "Same job: count it once",
  different: "Different jobs",
  link: (name: string) => `Belongs to ${name}`,
  notTech: (cat: NonCompetitorCategory) => `Not a technician (${CATEGORY_LABEL[cat]})`,
  englishName: (n: string) => `English name: ${n}`,
};

function describe(r: Resolution | null, people: Map<string, Person>): string {
  if (!r) return "—";
  switch (r.kind) {
    case "duplicate_confirmed": return `Same job: ${r.excludeJobIds.length} extra job(s) not counted; the office fixes the CRM`;
    case "duplicate_dismissed": return "Different jobs";
    case "identity_attach": return `Belongs to ${people.get(r.competitorId)?.name || r.competitorId}`;
    case "identity_not_competitor": return `Not a technician: ${CATEGORY_LABEL[r.category]}`;
    case "display_name": return `English name “${r.displayName}”`;
  }
}

/** Date · invoice · address · technician · status · profit · payment. */
function JobTable({ jobs, pick }: { jobs: ReviewJobView[]; pick?: { ids: string[]; onToggle: (id: string, on: boolean) => void } }) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="portal-table">
        <thead><tr><th>Date</th><th>Invoice</th><th>Address</th><th>Technician</th><th>Status</th><th style={{ textAlign: "right" }}>Profit</th><th>Payment</th>{pick && <th>Don&apos;t count</th>}</tr></thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id}>
              <td style={{ whiteSpace: "nowrap" }}>{j.date ?? "—"}</td>
              <td>{j.invoiceNumber ?? <span className="muted">—</span>}</td>
              <td style={{ minWidth: 180 }}>{j.deleted ? <span className="text-danger">no longer in the CRM</span> : j.address ?? <span className="muted">—</span>}</td>
              <td>{j.tech ?? "—"}{j.location ? <div className="muted small">{j.location}</div> : null}</td>
              <td>{j.status ?? "—"}</td>
              <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{j.profit === null ? "—" : dollars(Math.round(j.profit * 100))}</td>
              <td style={{ whiteSpace: "nowrap" }}>{j.payments.length ? j.payments.map((p) => <div key={p.method}>{p.method} <span className="muted">{dollars(Math.round(p.amount * 100))}</span></div>) : <span className="muted">—</span>}</td>
              {pick && <td><input type="checkbox" aria-label={`Don't count the job of ${j.date ?? ""} ${j.invoiceNumber ?? ""}`} checked={pick.ids.includes(j.id)} onChange={(e) => pick.onToggle(j.id, e.target.checked)} /></td>}
            </tr>
          ))}
          {jobs.length === 0 && <tr><td colSpan={pick ? 8 : 7} className="muted">No jobs found in the scanned weeks.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export default function ReviewQueue() {
  const [tab, setTab] = useState<Tab>("duplicate_group");
  const [cases, setCases] = useState<ReviewCaseDoc[]>([]);
  const [ready, setReady] = useState<Readiness | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [me, setMe] = useState<Me | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [extra, setExtra] = useState<Extra>({ jobInfo: {}, matchedOn: {}, identityJobs: {} });
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState<{ text: string; lang: ReviewMessageLang } | null>(null);
  const [weeks, setWeeks] = useState(12);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams();
      if (tab === "pending") q.set("status", "pending_owner");
      else if (tab === "done") q.set("status", "resolved");
      else { q.set("kind", tab); q.set("status", "open"); }
      const [d, o] = await Promise.all([
        api<{ cases: ReviewCaseDoc[]; readiness: Readiness; people: Person[] } & Partial<Extra>>(`/api/arena/admin/review?${q}`),
        api<{ me: Me; userNames: Record<string, string> }>("/api/arena/admin/overview"),
      ]);
      setCases(d.cases); setReady(d.readiness); setPeople(d.people); setMe(o.me); setNames(o.userNames); setErr(null);
      setExtra({ jobInfo: d.jobInfo ?? {}, matchedOn: d.matchedOn ?? {}, identityJobs: d.identityJobs ?? {} });
      setSelected((s) => s.filter((id) => d.cases.some((c) => c._id === id)));
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  }, [tab]);
  useEffect(() => { void load(); }, [load]);

  const peopleById = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const who = (id: string | null) => (id ? names[id] || id : "—");
  const jobsOf = (c: ReviewCaseDoc): ReviewJobView[] => c.kind === "duplicate_group"
    ? (c.data as DuplicateCaseData).jobs.map((j) => extra.jobInfo[j.id] ?? { id: j.id, date: null, invoiceNumber: null, address: null, payments: [], tech: j.tech, location: null, status: j.status, profit: j.profit, deleted: false })
    : c.kind === "identity_name" ? extra.identityJobs[c._id] ?? [] : [];

  const decide = useCallback(async (c: ReviewCaseDoc, resolution: Resolution, answer: string, note = "") => {
    await api(`/api/arena/admin/review/${encodeURIComponent(c._id)}`, { method: "POST", body: { op: "resolve", resolution, reason: note.trim() ? `${answer} — ${note.trim()}` : answer } });
  }, []);
  const sameJob = (c: ReviewCaseDoc, exclude?: string[]): Resolution => {
    const ids = (c.data as DuplicateCaseData).jobs.map((j) => j.id);
    return { kind: "duplicate_confirmed", excludeJobIds: exclude ?? ids.slice(1) };
  };

  const bulk = async (kind: "same" | "different") => {
    const chosen = cases.filter((c) => selected.includes(c._id) && c.kind === "duplicate_group" && c.status === "open");
    if (!chosen.length) return;
    if (!window.confirm(`Answer ${chosen.length} case(s): “${kind === "same" ? ANSWER.same : ANSWER.different}”?`)) return;
    setBusy(true); setErr(null);
    let done = 0;
    try {
      for (const c of chosen) { await decide(c, kind === "same" ? sameJob(c) : { kind: "duplicate_dismissed" }, kind === "same" ? ANSWER.same : ANSWER.different); done++; }
      setMsg(`Answered ${done} case(s).`); setSelected([]);
    } catch (e) { setErr(`Answered ${done} of ${chosen.length}. ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); await load(); }
  };

  const toMessageCase = (c: ReviewCaseDoc): ReviewMessageCase => {
    if (c.kind === "duplicate_group") { const d = c.data as DuplicateCaseData; return { kind: "duplicate_group", technician: d.competitorName, date: d.date, jobs: jobsOf(c), matchedOn: extra.matchedOn[c._id] ?? [] }; }
    if (c.kind === "identity_name") { const d = c.data as IdentityCaseData; return { kind: "identity_name", crmName: d.crmName, jobCount: d.jobs, locations: d.locations, jobs: jobsOf(c).slice(0, 5) }; }
    const d = c.data as DisplayNameCaseData; return { kind: "display_name", currentName: d.currentName, fullName: d.fullName ?? null, crmNames: d.crmNames };
  };
  const makeMessage = (lang: ReviewMessageLang) => {
    const chosen = cases.filter((c) => selected.includes(c._id));
    if (chosen.length) setMessage({ lang, text: buildReviewMessage(chosen.map(toMessageCase), { lang }) });
  };

  async function scan() {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api<{ weeks: string[]; added: number; refreshed: number }>("/api/arena/admin/review", { method: "POST", body: { weeks } });
      setMsg(`Scanned ${r.weeks.length} week(s), ${weekLabel(r.weeks[0])} to ${weekLabel(r.weeks[r.weeks.length - 1])}: ${r.added} new case(s), ${r.refreshed} already known.`);
      await load();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }

  const k = ready?.byKind;
  const pendingTotal = k ? k.duplicate_group.pendingOwner + k.identity_name.pendingOwner + k.display_name.pendingOwner : 0;
  const doneTotal = k ? k.duplicate_group.resolved + k.identity_name.resolved + k.display_name.resolved : 0;
  const tabs: [Tab, string, number][] = [
    ["duplicate_group", "Duplicates", k?.duplicate_group.open ?? 0],
    ["identity_name", "Unlinked names", k?.identity_name.open ?? 0],
    ...((k?.display_name.open ?? 0) > 0 || tab === "display_name" ? [["display_name", "English names", k?.display_name.open ?? 0] as [Tab, string, number]] : []),
    ...(pendingTotal > 0 || tab === "pending" ? [["pending", "Waiting for owner", pendingTotal] as [Tab, string, number]] : []),
    ["done", "Done", doneTotal],
  ];
  const toCheck = k ? k.duplicate_group.open + k.identity_name.open + k.display_name.open + pendingTotal : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {ready && (
        <div className={`portal-alert ${toCheck === 0 ? "portal-alert-good" : "portal-alert-info"}`} role="status">
          {toCheck === 0 ? "Nothing to check. Every case has an answer." : <><b>{toCheck}</b> case(s) to check. Answer each one with a single click, or send a list to an employee on WhatsApp.</>}
        </div>
      )}

      <div role="tablist" aria-label="Review cases" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {tabs.map(([id, label, n]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`portal-btn ${tab === id ? "portal-btn-primary" : ""}`}
            onClick={() => { setTab(id); setSelected([]); setMessage(null); setMsg(null); }} data-testid={`arena-review-tab-${id}`}>
            {label} <span className="pill" style={{ marginLeft: 4 }}>{n}</span>
          </button>
        ))}
      </div>

      {cases.length > 0 && tab !== "done" && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }} data-testid="arena-review-message-bar">
          <label className="small"><input type="checkbox" checked={selected.length === cases.length && cases.length > 0}
            onChange={(e) => setSelected(e.target.checked ? cases.map((c) => c._id) : [])} /> Select all ({cases.length})</label>
          <span className="small"><b>{selected.length}</b> ticked</span>
          {tab === "duplicate_group" && me?.canReview && (
            <>
              <button className="portal-btn" disabled={busy || !selected.length} onClick={() => bulk("same")} data-testid="arena-review-bulk-same">Answer all: {ANSWER.same}</button>
              <button className="portal-btn" disabled={busy || !selected.length} onClick={() => bulk("different")} data-testid="arena-review-bulk-different">Answer all: {ANSWER.different}</button>
            </>
          )}
          <button className="portal-btn portal-btn-primary" disabled={!selected.length} onClick={() => makeMessage("he")} data-testid="arena-review-message-btn">WhatsApp (Hebrew)</button>
          <button className="portal-btn portal-btn-primary" disabled={!selected.length} onClick={() => makeMessage("en")} data-testid="arena-review-message-btn-en">WhatsApp (English)</button>
        </div>
      )}
      {message !== null && <CopyMessageBox title={`WhatsApp message: jobs to check (${message.lang === "he" ? "Hebrew" : "English"})`} text={message.text} lang={message.lang}
        note="Dates, invoices, addresses, technicians and amounts only: no customer names or phone numbers. Nothing is sent from here."
        onClose={() => setMessage(null)} />}
      {msg && <div className="portal-alert portal-alert-info" role="status">{msg}</div>}
      {err && <div className="portal-alert portal-alert-error" role="alert">{err}</div>}

      {cases.length === 0 && <div className="portal-empty">{tab === "done" ? "No answered cases yet." : "Nothing here. 🎉"}</div>}
      {cases.map((c) => (
        <CaseCard key={c._id} c={c} me={me} people={people} peopleById={peopleById} who={who} jobs={jobsOf(c)}
          matchedOn={extra.matchedOn[c._id] ?? []} ticked={selected.includes(c._id)}
          onTick={(on) => setSelected((x) => (on ? [...x, c._id] : x.filter((y) => y !== c._id)))}
          decide={decide} sameJob={sameJob} onChanged={load} />
      ))}

      {me?.canReview && (
        <details style={{ marginTop: 8 }}>
          <summary className="small" style={{ cursor: "pointer" }}>Scan the CRM for new cases</summary>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginTop: 8 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="portal-label">Weeks to scan</span>
              <input className="portal-input" type="number" min={1} max={26} value={weeks} onChange={(e) => setWeeks(Math.max(1, Math.min(26, Number(e.target.value) || 1)))} style={{ width: 90 }} />
            </label>
            <button className="portal-btn" disabled={busy} onClick={scan}>{busy ? "Scanning…" : "Scan now"}</button>
            <span className="muted small">Reads the CRM only. Cases you already answered keep their answers.{ready ? ` Launch check: ${ready.launchReady ? "clear" : `${ready.launchBlocking} case(s) open`}.` : ""}</span>
          </div>
        </details>
      )}
    </div>
  );
}

function CaseCard({ c, me, people, peopleById, who, jobs, matchedOn, ticked, onTick, decide, sameJob, onChanged }: {
  c: ReviewCaseDoc; me: Me | null; people: Person[]; peopleById: Map<string, Person>; who: (id: string | null) => string;
  jobs: ReviewJobView[]; matchedOn: Match[]; ticked: boolean; onTick: (on: boolean) => void;
  decide: (c: ReviewCaseDoc, r: Resolution, answer: string, note?: string) => Promise<void>;
  sameJob: (c: ReviewCaseDoc, exclude?: string[]) => Resolution;
  onChanged: () => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [personId, setPersonId] = useState("");
  const [category, setCategory] = useState<NonCompetitorCategory>((c.kind === "identity_name" && (c.data as IdentityCaseData).suggestedCategory) || "other");
  const [englishName, setEnglishName] = useState("");
  const [choose, setChoose] = useState(false);
  const [exclude, setExclude] = useState<string[]>(() => (c.kind === "duplicate_group" ? (c.data as DuplicateCaseData).jobs.slice(1).map((j) => j.id) : []));
  const [history, setHistory] = useState<ReviewEventDoc[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/api/arena/admin/review/${encodeURIComponent(c._id)}`;
  const can = !!me?.canReview;
  const open = c.status === "open";

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null);
    try { await fn(); await onChanged(); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  // Mirrors review.ts needsOwner: linking a person, English names, and duplicates that could change prizes.
  const needsOwnerNote = !me?.isOwner && (c.kind === "display_name" || (c.kind === "duplicate_group" && (c.data as DuplicateCaseData).mayAffectPrizes));
  const linkNeedsOwner = !me?.isOwner && c.kind === "identity_name";

  let title = "";
  if (c.kind === "duplicate_group") { const d = c.data as DuplicateCaseData; title = `${d.competitorName} · ${d.date}`; }
  else if (c.kind === "identity_name") { const d = c.data as IdentityCaseData; title = `“${d.crmName}” · ${d.jobs} job(s)${d.locations.length ? ` · ${d.locations.join(", ")}` : ""}`; }
  else { const d = c.data as DisplayNameCaseData; title = `${d.currentName}${d.fullName && d.fullName !== d.currentName ? ` (${d.fullName})` : ""}`; }

  return (
    <div className="portal-card" style={{ display: "flex", flexDirection: "column", gap: 8 }} data-testid="arena-review-card">
      <div style={{ display: "flex", gap: 10, alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap" }}>
        <label style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer" }}>
          {c.status !== "resolved" && <input type="checkbox" checked={ticked} onChange={(e) => onTick(e.target.checked)} aria-label="Tick this case" data-testid="arena-review-tick" style={{ marginTop: 4 }} />}
          <span>
            <b>{title}</b>
            <div className="small">
              {c.kind === "duplicate_group" && <>Same job entered twice? {matchedOn.length ? <>Flagged: <b>{matchedOn.map((m) => MATCH_LABEL[m]).join(" + ")}</b></> : null}
                {(c.data as DuplicateCaseData).mayAffectPrizes && <span className="pill pill-pending" style={{ marginLeft: 6 }}>Could change prizes</span>}</>}
              {c.kind === "identity_name" && <>This CRM technician name isn&apos;t linked to any person.{(c.data as IdentityCaseData).suggestedCategory === "location_pool" ? " It looks like a location name." : ""}</>}
              {c.kind === "display_name" && <>Needs a name in English letters for the leaderboard. CRM names: {(c.data as DisplayNameCaseData).crmNames.join(", ")}</>}
            </div>
          </span>
        </label>
        <span className="muted small">{c.weeks.map(weekLabel).join(", ")}</span>
      </div>

      {c.kind !== "display_name" && c.status !== "resolved" && (
        <JobTable jobs={c.kind === "identity_name" ? jobs.slice(0, 5) : jobs}
          pick={c.kind === "duplicate_group" && choose ? { ids: exclude, onToggle: (id, on) => setExclude((x) => (on ? [...x, id] : x.filter((y) => y !== id))) } : undefined} />
      )}
      {c.kind === "identity_name" && c.status !== "resolved" && jobs.length > 5 && <div className="muted small">Showing the latest 5 of {(c.data as IdentityCaseData).jobs} jobs.</div>}

      {open && can && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {c.kind === "duplicate_group" && !choose && (
            <>
              <button className="portal-btn portal-btn-primary" disabled={busy} onClick={() => run(() => decide(c, sameJob(c), ANSWER.same, note))} data-testid="arena-review-same">{ANSWER.same}</button>
              <button className="portal-btn" disabled={busy} onClick={() => run(() => decide(c, { kind: "duplicate_dismissed" }, ANSWER.different, note))} data-testid="arena-review-different">{ANSWER.different}</button>
              {(c.data as DuplicateCaseData).jobs.length > 2 && <button className="portal-btn portal-btn-ghost" onClick={() => setChoose(true)}>Choose which jobs</button>}
            </>
          )}
          {c.kind === "duplicate_group" && choose && (
            <>
              <button className="portal-btn portal-btn-primary" disabled={busy || exclude.length === 0} onClick={() => run(() => decide(c, sameJob(c, exclude), `${ANSWER.same} (${exclude.length} not counted)`, note))}>Don&apos;t count the ticked jobs</button>
              <button className="portal-btn portal-btn-ghost" onClick={() => setChoose(false)}>Cancel</button>
            </>
          )}
          {c.kind === "identity_name" && (
            <>
              <select className="portal-select" value={personId} onChange={(e) => setPersonId(e.target.value)} aria-label="Belongs to">
                <option value="">Belongs to…</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name || p.id}{p.crmNames.length ? ` (${p.crmNames.join(", ")})` : ""}</option>)}
              </select>
              <button className="portal-btn portal-btn-primary" disabled={busy || !personId}
                onClick={() => run(() => decide(c, { kind: "identity_attach", competitorId: personId }, ANSWER.link(peopleById.get(personId)?.name || personId), note))} data-testid="arena-review-link">Link</button>
              <span className="muted small">or</span>
              <select className="portal-select" value={category} onChange={(e) => setCategory(e.target.value as NonCompetitorCategory)} aria-label="Not a technician because">
                {(Object.keys(CATEGORY_LABEL) as NonCompetitorCategory[]).map((x) => <option key={x} value={x}>{CATEGORY_LABEL[x]}</option>)}
              </select>
              <button className="portal-btn" disabled={busy} onClick={() => run(() => decide(c, { kind: "identity_not_competitor", category }, ANSWER.notTech(category), note))} data-testid="arena-review-not-tech">Not a technician</button>
            </>
          )}
          {c.kind === "display_name" && (
            <>
              <input className="portal-input" value={englishName} onChange={(e) => setEnglishName(e.target.value)} placeholder="Name in English, e.g. Adar S." style={{ maxWidth: 260 }} aria-label="English name" />
              <button className="portal-btn portal-btn-primary" disabled={busy || !englishName.trim()} onClick={() => run(() => decide(c, { kind: "display_name", displayName: englishName.trim() }, ANSWER.englishName(englishName.trim()), note))}>Save</button>
            </>
          )}
          <input className="portal-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" style={{ maxWidth: 220 }} aria-label="Note (optional)" />
          {needsOwnerNote && <span className="muted small">The owner confirms this before it takes effect.</span>}
          {linkNeedsOwner && <span className="muted small">Linking to a person waits for the owner&apos;s confirmation.</span>}
        </div>
      )}

      {c.status !== "open" && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span><b>{c.status === "pending_owner" ? "Proposed:" : "Answer:"}</b> {describe(c.resolution, peopleById)}</span>
          <span className="muted small">{who(c.decidedBy)} · {when(c.decidedAt)}{c.reason ? ` · “${c.reason}”` : ""}</span>
          {c.status === "pending_owner" && me?.isOwner && (
            <>
              <button className="portal-btn portal-btn-primary" disabled={busy} onClick={() => run(() => api(url, { method: "POST", body: { op: "confirm" } }))}>Confirm</button>
              <button className="portal-btn" disabled={busy} onClick={() => { const r = window.prompt("Why send it back?", ""); if (r) void run(() => api(url, { method: "POST", body: { op: "reject", reason: r } })); }}>Send back</button>
            </>
          )}
          {can && <button className="portal-btn portal-btn-ghost" disabled={busy} onClick={() => { const r = window.prompt("Reopen this case. Why?", ""); if (r) void run(() => api(url, { method: "POST", body: { op: "reopen", reason: r } })); }}>Reopen</button>}
        </div>
      )}
      {err && <div className="portal-alert portal-alert-error" role="alert">{err}</div>}
      <div>
        <button className="portal-btn portal-btn-ghost small" onClick={async () => {
          if (history) return setHistory(null);
          try { setHistory((await api<{ history: ReviewEventDoc[] }>(url)).history); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
        }}>{history ? "Hide history" : "History"}</button>
        {history && (
          <ol style={{ margin: "8px 0 0", paddingLeft: 20, display: "flex", flexDirection: "column", gap: 4 }} className="small">
            {history.map((h) => (
              <li key={h._id}>{when(h.at)} · <b>{h.action}</b> by {who(h.by)}{h.reason ? ` · “${h.reason}”` : ""}
                {h.after.resolution && h.action !== "detected" ? ` · ${describe(h.after.resolution, peopleById)}` : ""}</li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
