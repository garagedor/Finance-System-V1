"use client";
// Owner: post an approved official week's prizes to the CRM Balance Reports.
// Preview first; posting is owner-only, insert-only, audited; mistakes are voided with a reason.
import { useCallback, useEffect, useState } from "react";
import { api, dollars, when } from "./arena-ui";

interface Line {
  competitorId: string; displayName: string; place: number | null; mostImproved: boolean; amountCents: number;
  crmTechOptions: string[]; crmTech: string | null; location: string | null; areaManagerName: string | null;
  lmShareBp: number; lmChargeCents: number; companyPaysFull: boolean; posted: Credit | null; problems: string[];
}
interface Credit {
  _id: string; competitorId: string; displayName: string; crmTech: string; location: string; areaManagerName: string | null;
  amountCents: number; lmChargeCents: number; lmShareBp: number; creditDate: string; postedAt: string; voided: { by: string; at: string; reason: string } | null;
}
interface Data { isOwner: boolean; plan: { creditDate: string; lmShareBp: number; lines: Line[]; ready: Line[] }; credits: Credit[] }

const what = (l: { place: number | null; mostImproved: boolean }) => (l.mostImproved ? "Most Improved" : `#${l.place}`);

export default function PrizeCreditsPanel({ id, onDone }: { id: string; onDone: () => void }) {
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [paysFull, setPaysFull] = useState<string[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setD(await api<Data>(`/api/arena/admin/competitions/${id}/prize-credits`)); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  // Re-evaluate locally which lines the owner's choices unblock (the server re-checks on post).
  const lines = (d?.plan.lines ?? []).map((l) => {
    if (l.posted) return l;
    const probs = l.problems.filter((p) => !(p.startsWith("choose which CRM name") && choice[l.competitorId]) && !(p.includes("no location manager assigned") && paysFull.includes(l.competitorId)));
    return { ...l, problems: probs };
  });
  const pending = lines.filter((l) => !l.posted);
  const blocked = pending.filter((l) => l.problems.length > 0);

  const post = async () => {
    if (!d) return;
    const total = pending.reduce((s, l) => s + l.amountCents, 0);
    if (!window.confirm(`Post ${pending.length} prize(s), ${dollars(total)} in total, to the Balance Reports dated ${d.plan.creditDate}?\n\nTechnicians are credited the full prize; location managers are charged their share. This is audited. A mistake can be voided later with a reason.`)) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ inserted: string[]; skipped: string[]; message?: string }>(`/api/arena/admin/competitions/${id}/prize-credits`, { method: "POST", body: { action: "post", techChoice: choice, companyPaysFull: paysFull } });
      setMsg(r.message ?? `Posted ${r.inserted.length} prize credit(s)${r.skipped.length ? `, ${r.skipped.length} already posted` : ""}.`);
      await load(); onDone();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const voidIt = async (c: Credit) => {
    const reason = window.prompt(`Void the prize credit for ${c.displayName} (${dollars(c.amountCents)})?\nIt disappears from the Balance Reports; the record stays in the audit.\n\nReason (required):`, "");
    if (!reason) return;
    setBusy(true);
    try { await api(`/api/arena/admin/competitions/${id}/prize-credits`, { method: "POST", body: { action: "void", creditId: c._id, reason } }); await load(); onDone(); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <div className="portal-card" style={{ display: "flex", flexDirection: "column", gap: 8 }} data-testid="arena-prize-credits">
      <b>Prizes → Balance Reports</b>
      {err && <div className="portal-alert portal-alert-error" role="alert">{err}</div>}
      {!d && !err && <div className="muted small">Loading…</div>}
      {d && (
        <>
          <div className="muted small">
            Dated <b>{d.plan.creditDate}</b>, the last day of the competition week, so each prize is a line in that week&apos;s Balance Report.
            Technician: the company owes the full prize (Tech mode). Location manager: charged {d.plan.lmShareBp / 100}% of each prize (Location mode of the same technician&apos;s report).
            The ledger &quot;Add CRM Balance Report&quot; includes them.
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="portal-table">
              <thead><tr><th>Winner</th><th>Prize</th><th>CRM technician</th><th>Location</th><th>Location manager pays</th><th>Status</th></tr></thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.competitorId}>
                    <td>{l.displayName}<div className="muted small">{what(l)}</div></td>
                    <td style={{ fontVariantNumeric: "tabular-nums" }}>{dollars(l.amountCents)}</td>
                    <td>
                      {!l.posted && l.crmTechOptions.length > 1 ? (
                        <select value={choice[l.competitorId] ?? ""} onChange={(e) => setChoice((c) => ({ ...c, [l.competitorId]: e.target.value }))} aria-label={`CRM name for ${l.displayName}`}>
                          <option value="">Choose…</option>
                          {l.crmTechOptions.map((n) => <option key={n} value={n}>{n}</option>)}
                        </select>
                      ) : (l.posted?.crmTech ?? l.crmTech ?? "—")}
                    </td>
                    <td>{l.posted?.location ?? l.location ?? "—"}</td>
                    <td>
                      {(l.posted ? l.posted.areaManagerName : l.areaManagerName)
                        ? <>{l.posted?.areaManagerName ?? l.areaManagerName}: {dollars(l.posted?.lmChargeCents ?? l.lmChargeCents)}</>
                        : l.location && !l.posted ? (
                          <label className="small"><input type="checkbox" checked={paysFull.includes(l.competitorId)}
                            onChange={(e) => setPaysFull((x) => (e.target.checked ? [...x, l.competitorId] : x.filter((y) => y !== l.competitorId)))} /> no manager: company pays the whole prize</label>
                        ) : <span className="muted">company pays all</span>}
                    </td>
                    <td className="small">
                      {l.posted ? <span className="pill pill-paid">Posted {when(l.posted.postedAt)}</span>
                        : l.problems.length ? <span className="text-danger">{l.problems.join("; ")}</span> : <span className="muted">ready</span>}
                    </td>
                  </tr>
                ))}
                {lines.length === 0 && <tr><td colSpan={6} className="muted">No prizes this week.</td></tr>}
              </tbody>
            </table>
          </div>
          {d.isOwner && pending.length > 0 && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button className="portal-btn portal-btn-primary" disabled={busy || blocked.length > 0} onClick={post} data-testid="arena-prize-post">
                Post {pending.length} prize(s) to the Balance Reports
              </button>
              {blocked.length > 0 && <span className="small text-danger">Resolve the red items first.</span>}
            </div>
          )}
          {d.isOwner && d.credits.some((c) => !c.voided && c.creditDate !== d.plan.creditDate) && (
            <div className="portal-alert portal-alert-warn" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span>Some prizes were posted on another date. Move them to <b>{d.plan.creditDate}</b> (void and post again, audited).</span>
              <button className="portal-btn portal-btn-primary" disabled={busy} data-testid="arena-prize-redate" onClick={async () => {
                if (!window.confirm(`Move the posted prizes to ${d.plan.creditDate}? Each is voided and posted again on that date.`)) return;
                setBusy(true);
                try { const r = await api<{ moved: number }>(`/api/arena/admin/competitions/${id}/prize-credits`, { method: "POST", body: { action: "redate" } }); setMsg(`Moved ${r.moved} prize(s) to ${d.plan.creditDate}.`); await load(); onDone(); }
                catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
                finally { setBusy(false); }
              }}>Move to the competition week</button>
            </div>
          )}
          {!d.isOwner && <div className="muted small">Only the owner can post prizes.</div>}
          {msg && <div className="portal-alert portal-alert-info">{msg}</div>}
          {d.credits.length > 0 && (
            <details>
              <summary className="small">All prize credits for this week ({d.credits.length})</summary>
              <table className="portal-table">
                <thead><tr><th>Credit</th><th>Technician</th><th>Prize</th><th>Manager</th><th>Dated</th><th>State</th><th /></tr></thead>
                <tbody>{d.credits.map((c) => (
                  <tr key={c._id}>
                    <td className="small"><code>{c._id.split(":").slice(1).join(":").slice(0, 14)}</code></td>
                    <td>{c.displayName}<div className="muted small">{c.crmTech} · {c.location}</div></td>
                    <td>{dollars(c.amountCents)}</td>
                    <td>{c.areaManagerName ? `${c.areaManagerName}: ${dollars(c.lmChargeCents)}` : "—"}</td>
                    <td>{c.creditDate}</td>
                    <td className="small">{c.voided ? <span className="text-danger">Voided {when(c.voided.at)}: {c.voided.reason}</span> : "Active"}</td>
                    <td>{d.isOwner && !c.voided && <button className="portal-btn" disabled={busy} onClick={() => voidIt(c)}>Void</button>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </details>
          )}
        </>
      )}
    </div>
  );
}
