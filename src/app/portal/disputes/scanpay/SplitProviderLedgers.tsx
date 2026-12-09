"use client";

// Provider ledgers for a SPLIT job: each half's provider is charged on its own
// ledger, so the post dialogs show one picker per half instead of one for the
// item. Pre-selects the provider ledger named after that half's provider;
// anything else is the person's choice — guessing the wrong provider's ledger
// is worse than asking.

import { useEffect } from "react";

type Ledger = { _id: string; holder_name: string; role: string; location: string };
export type SplitHalfRef = { jobId: string; provider: string | null };

const isProvider = (role: string) => role.toLowerCase().replace(/[\s_-]+/g, "") === "provider";

export function allChosen(split: SplitHalfRef[], chosen: Record<string, string>): boolean {
  return split.every((h) => !!chosen[h.jobId]);
}

export default function SplitProviderLedgers({
  split, ledgers, chosen, onChange,
}: {
  split: SplitHalfRef[];
  ledgers: Ledger[];
  chosen: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
}) {
  const providers = ledgers.filter((l) => isProvider(l.role));
  const others = ledgers.filter((l) => !isProvider(l.role));

  // Pre-select by name once the ledgers arrive.
  useEffect(() => {
    if (!ledgers.length) return;
    const next = { ...chosen };
    let changed = false;
    for (const h of split) {
      if (next[h.jobId]) continue;
      const name = (h.provider ?? "").trim().toLowerCase();
      const hits = name ? providers.filter((l) => l.holder_name.trim().toLowerCase() === name) : [];
      if (hits.length === 1) { next[h.jobId] = hits[0]._id; changed = true; }
    }
    if (changed) onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ledgers.length]);

  return (
    <div style={{ display: "grid", gap: 8, marginBottom: 12 }}>
      <div className="muted small">Split job: each provider is charged its own half, on its own ledger.</div>
      {split.map((h, i) => (
        <div key={h.jobId}>
          <label className="portal-label">Half {i + 1} · {h.provider ?? "—"}</label>
          <select className="portal-input" value={chosen[h.jobId] ?? ""}
            onChange={(e) => onChange({ ...chosen, [h.jobId]: e.target.value })}>
            <option value="">— choose a ledger —</option>
            {providers.length > 0 && (
              <optgroup label="Provider ledgers">
                {providers.map((l) => <option key={l._id} value={l._id}>{l.holder_name}{l.location ? ` · ${l.location}` : ""}</option>)}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label="Other ledgers">
                {others.map((l) => <option key={l._id} value={l._id}>{l.holder_name}{l.role ? ` · ${l.role}` : ""}{l.location ? ` · ${l.location}` : ""}</option>)}
              </optgroup>
            )}
          </select>
        </div>
      ))}
    </div>
  );
}
