"use client";
// A ready-to-send WhatsApp text with a copy button (nothing is sent from the CRM).
import { useState } from "react";

export default function CopyMessageBox({ title, text, note, onClose, lang = "he" }: { title: string; text: string; note: string; onClose: () => void; lang?: "he" | "en" }) {
  const [copied, setCopied] = useState<"" | "ok" | "fail">("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied("ok"); }
    catch { setCopied("fail"); }
  };
  return (
    <div className="portal-card" style={{ display: "flex", flexDirection: "column", gap: 8 }} data-testid="arena-copy-message">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <b>{title}</b>
        <div style={{ display: "flex", gap: 6 }}>
          <button className="portal-btn portal-btn-primary" onClick={copy} data-testid="arena-copy-message-btn">Copy message</button>
          <button className="portal-btn" onClick={onClose}>Close</button>
        </div>
      </div>
      <textarea readOnly dir={lang === "he" ? "rtl" : "ltr"} lang={lang} value={text} rows={Math.min(28, text.split("\n").length + 1)}
        onFocus={(e) => e.currentTarget.select()} style={{ width: "100%", fontFamily: "inherit", fontSize: 14, lineHeight: 1.5 }} />
      <div className="muted small">
        {copied === "ok" ? "Copied. Paste it into WhatsApp." : copied === "fail" ? "Copy was blocked by the browser: click in the box, select all and copy." : note}
      </div>
    </div>
  );
}
