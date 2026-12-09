"use client";

// Split job on an inbox dispute (lib/dispute-split).
//   · not split, a sibling found → "Looks like a split job" + Confirm split
//   · split                      → the halves, their share of the dispute and
//                                  of the AM + Technician charge, + Undo split
//                                  while nothing is posted.
// A split is never assumed (owner rule 2026-12-09): the button is the decision.

import { useState } from "react";
import { useRouter } from "next/navigation";

export type SplitSiblingView = { jobId: string; provider: string | null; collected: number; address: string | null; status: string | null };
export type SplitHalfView = {
  jobId: string; provider: string | null; collected: number; amount: number;
  recordId: string | null; amLedgerCharge: number | null; providerCharge: number | null; computeError: string | null;
};

const money = (n: number) => `$${(Math.round(n * 100) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const box: React.CSSProperties = {
  marginTop: 10, padding: "9px 11px", borderRadius: 10, fontSize: 12.5,
  background: "rgba(129,140,248,0.08)", border: "1px solid rgba(129,140,248,0.25)", maxWidth: 520,
};

export default function SplitJobPanel({
  endpoint, mainProvider, mainCollected, siblings, halves, confirmedBy, noun = "dispute",
}: {
  /** "dispute" or "refund" — only changes the wording. */
  noun?: "dispute" | "refund";
  endpoint: string;
  mainProvider: string | null;
  mainCollected: number | null;
  siblings?: SplitSiblingView[];
  halves?: SplitHalfView[];
  confirmedBy?: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function act(body: Record<string, unknown>) {
    setBusy(true); setErr(null);
    try {
      const res = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      router.refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed");
    } finally { setBusy(false); }
  }

  if (halves?.length) {
    const anyPosted = halves.some((h) => h.recordId);
    return (
      <div style={box}>
        <div style={{ fontWeight: 600, color: "#c7d2fe", marginBottom: 6 }}>
          Split job · {halves.length} providers{confirmedBy ? <span className="muted" style={{ fontWeight: 400 }}> · confirmed by {confirmedBy}</span> : null}
        </div>
        <div style={{ display: "grid", gap: 3 }}>
          {halves.map((h, i) => (
            <div key={h.jobId} style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <span>
                Half {i + 1} · <b>{h.provider ?? "—"}</b> <span className="muted">collected {money(h.collected)}</span>
                {h.recordId ? <span style={{ color: "#34d399" }}> · posted</span> : null}
              </span>
              <span className="money">
                {money(h.amount)}
                {h.amLedgerCharge != null ? <span className="muted"> · AM+Tech {money(h.amLedgerCharge)}</span> : null}
                {h.providerCharge != null ? <span className="muted"> · Prov {money(h.providerCharge)}</span> : null}
              </span>
            </div>
          ))}
          {halves.map((h, i) => h.computeError ? <div key={`e${h.jobId}`} style={{ color: "#f59e0b" }}>Half {i + 1}: {h.computeError}</div> : null)}
        </div>
        <div className="muted small" style={{ marginTop: 6 }}>
          Each half is charged on its own: AM + Technician from both halves, each provider for its own half.
        </div>
        {!anyPosted && (
          <button className="portal-btn portal-btn-ghost" style={{ marginTop: 6, padding: "3px 9px", fontSize: 11 }} disabled={busy}
            onClick={() => act({ action: "split-undo" })}>{busy ? "…" : "Undo split"}</button>
        )}
        {err && <div className="portal-alert portal-alert-error" style={{ marginTop: 6 }}>{err}</div>}
      </div>
    );
  }

  if (!siblings?.length) return null;
  const all = [mainCollected ?? 0, ...siblings.map((s) => s.collected)];
  const total = all.reduce((s, x) => s + x, 0);
  return (
    <div style={{ ...box, background: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.3)" }}>
      <div style={{ fontWeight: 600, color: "#fbbf24", marginBottom: 4 }}>Looks like a split job</div>
      <div>
        Same address, same day, same technician, also entered under{" "}
        {siblings.map((s, i) => (
          <span key={s.jobId}>{i ? ", " : ""}<b>{s.provider ?? "—"}</b> ({money(s.collected)}{s.status ? ` · ${s.status}` : ""})</span>
        ))}
        . This job ({mainProvider ?? "—"}) collected {mainCollected != null ? money(mainCollected) : "—"} of {money(total)}.
      </div>
      <div className="muted small" style={{ marginTop: 4 }}>
        If it is one customer payment split between providers, confirm it. The {noun} is then divided by what each half collected, and each provider is charged for its own half.
      </div>
      <button className="portal-btn portal-btn-primary" style={{ marginTop: 6, padding: "4px 10px", fontSize: 11 }} disabled={busy}
        onClick={() => act({ action: "split-confirm", jobIds: siblings.map((s) => s.jobId) })}>{busy ? "…" : "Confirm split"}</button>
      {err && <div className="portal-alert portal-alert-error" style={{ marginTop: 6 }}>{err}</div>}
    </div>
  );
}
