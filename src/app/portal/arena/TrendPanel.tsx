"use client";
// Week over week: each technician's rank and score across the last weeks, with
// the change since the previous week. Read-only, from stored standings.
import { useState } from "react";
import { api, dollars, weekLabel } from "./arena-ui";

interface Cell { rank: number; score: number; eligible: boolean; prizeCents: number; jobs: number }
interface Trend {
  weeks: { weekStart: string; status: string; beta: boolean; kind: string }[];
  people: { competitorId: string; displayName: string; location: string; cells: (Cell | null)[]; rankChange: number | null; scoreChange: number | null }[];
}

export default function TrendPanel() {
  const [n, setN] = useState(6);
  const [d, setD] = useState<Trend | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const load = async (weeks = n) => {
    setBusy(true);
    try { setD(await api<Trend>(`/api/arena/admin/trend?weeks=${weeks}`)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const needle = q.trim().toLowerCase();
  const people = (d?.people ?? []).filter((p) => !needle || p.displayName.toLowerCase().includes(needle) || p.location.toLowerCase().includes(needle));
  return (
    <div className="portal-card" style={{ display: "flex", flexDirection: "column", gap: 10 }} data-testid="arena-trend">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div>
          <b>Week over week</b>
          <div className="muted small">Rank and score per week, newest first. ▲/▼ compares the newest week with the week before.</div>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }} data-testid="arena-results-filters">
          {d && <input type="search" placeholder="Search technician or location" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search technician or location" />}
          <select value={n} onChange={(e) => { const v = Number(e.target.value); setN(v); if (d) void load(v); }} aria-label="Weeks">
            {[4, 6, 8, 12].map((x) => <option key={x} value={x}>Last {x} weeks</option>)}
          </select>
          <button className="portal-btn" disabled={busy} onClick={() => load()}>{d ? "Refresh" : "Show"}</button>
        </div>
      </div>
      {error && <div className="portal-alert portal-alert-error" role="alert">{error}</div>}
      {d && (
        <div style={{ overflowX: "auto" }}>
          <table className="portal-table">
            <thead>
              <tr>
                <th>Technician</th><th>Location</th><th title="Places moved since the previous week">Change</th>
                {d.weeks.map((w) => (
                  <th key={w.weekStart} title={`${w.status}${w.beta ? " · LIVE BETA" : ""} · ${w.kind}`}>
                    {weekLabel(w.weekStart)}{w.beta ? <span className="muted small"> (beta)</span> : null}
                    <div className="muted small" style={{ fontWeight: 400 }}>{w.kind === "approved" ? "official" : w.kind === "live" ? "live" : "provisional"}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.competitorId}>
                  <td>{p.displayName}</td>
                  <td>{p.location}</td>
                  <td style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                    {p.rankChange === null ? <span className="muted">—</span>
                      : p.rankChange > 0 ? <span style={{ color: "var(--ds-accent, #2bb673)" }}>▲ {p.rankChange}</span>
                      : p.rankChange < 0 ? <span className="text-danger">▼ {-p.rankChange}</span>
                      : <span className="muted">=</span>}
                    {p.scoreChange !== null && <span className="muted small"> ({p.scoreChange > 0 ? "+" : ""}{p.scoreChange.toFixed(2)})</span>}
                  </td>
                  {p.cells.map((c, i) => (
                    <td key={i} style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                      {c ? (
                        <>
                          <b>#{c.rank}</b> · {c.score.toFixed(2)}
                          <div className="muted small">{c.jobs} jobs{c.eligible ? " · qualified" : ""}{c.prizeCents ? ` · ${dollars(c.prizeCents)}` : ""}</div>
                        </>
                      ) : <span className="muted">—</span>}
                    </td>
                  ))}
                </tr>
              ))}
              {people.length === 0 && <tr><td colSpan={3 + d.weeks.length} className="muted">Nobody matches.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
