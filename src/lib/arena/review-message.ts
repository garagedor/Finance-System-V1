/**
 * 317 LIVE ARENA · Hebrew WhatsApp message for an employee who must check jobs in
 * the CRM (data review queue). The owner/admin ticks review cases and copies the
 * text; nothing is sent from here. Admin data only: dates, invoices, addresses,
 * technicians, statuses, amounts — never the customer's name or phone number.
 * Dependency-free (browser + tests).
 */

export interface ReviewJobView {
  id: string;
  date: string | null;
  invoiceNumber: string | null;
  address: string | null;
  payments: { method: string; amount: number }[];
  tech: string | null;
  location: string | null;
  status: string | null;
  profit: number | null;
  deleted: boolean;
}

export type ReviewMessageCase =
  | { kind: "duplicate_group"; technician: string; date: string; jobs: ReviewJobView[]; matchedOn: ("phone" | "address" | "invoice")[] }
  | { kind: "identity_name"; crmName: string; jobCount: number; locations: string[]; jobs: ReviewJobView[] }
  | { kind: "display_name"; currentName: string; fullName: string | null; crmNames: string[] };

/** Latin text inside RTL lines: a LEFT-TO-RIGHT MARK after it keeps trailing punctuation in place. */
const LRM = "‎";
const ltr = (s: string) => `${s}${LRM}`;
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
/** "2026-11-27" → "27/11". */
export function shortDate(ymd: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd ?? "");
  return m ? `${m[3]}/${m[2]}` : "—";
}

const MATCH_HE: Record<"phone" | "address" | "invoice", string> = { phone: "אותו טלפון של לקוח", address: "אותה כתובת", invoice: "אותו מספר חשבונית" };

export function jobLine(j: ReviewJobView): string {
  if (j.deleted) return `• עבודה ${ltr(j.id.slice(-6))} — כבר לא קיימת ב-CRM`;
  const parts = [shortDate(j.date)];
  parts.push(j.invoiceNumber ? `חשבונית ${ltr(j.invoiceNumber)}` : "ללא חשבונית");
  if (j.address) parts.push(ltr(j.address));
  if (j.tech) parts.push(`טכנאי ${ltr(j.tech)}`);
  if (j.status) parts.push(ltr(j.status));
  if (j.profit !== null) parts.push(`רווח ${usd(j.profit)}`);
  if (j.payments.length) parts.push(j.payments.map((p) => `${ltr(p.method)} ${usd(p.amount)}`).join(" + "));
  return `• ${parts.join(" · ")}`;
}

export function buildReviewMessage(cases: ReviewMessageCase[], opts: { greeting?: string } = {}): string {
  const out: string[] = [];
  out.push("🔎 *בדיקת עבודות ב-CRM* — 317 LIVE ARENA");
  out.push(opts.greeting ?? "היי, נא לבדוק את העבודות הבאות ב-CRM ולעדכן אותי:");
  cases.forEach((c, i) => {
    out.push("");
    const n = `*${i + 1}.`;
    if (c.kind === "duplicate_group") {
      out.push(`${n} ייתכן שאותה עבודה הוזנה פעמיים* — ${ltr(c.technician)} · ${shortDate(c.date)}`);
      if (c.matchedOn.length) out.push(`למה: ${c.matchedOn.map((m) => MATCH_HE[m]).join(" + ")}`);
      for (const j of c.jobs) out.push(jobLine(j));
      out.push("👉 אם זו אותה עבודה — למחוק או לתקן את הכפולה. אם אלו עבודות שונות — לכתוב לי.");
    } else if (c.kind === "identity_name") {
      out.push(`${n} שם טכנאי שלא מקושר לאף אחד:* "${ltr(c.crmName)}" — ${c.jobCount} עבודות${c.locations.length ? ` (${c.locations.map(ltr).join(", ")})` : ""}`);
      for (const j of c.jobs) out.push(jobLine(j));
      if (c.jobCount > c.jobs.length) { const more = c.jobCount - c.jobs.length; out.push(more === 1 ? "…ועוד עבודה אחת" : `…ועוד ${more} עבודות`); }
      out.push("👉 של מי השם הזה? לתקן את שם הטכנאי בעבודות, או לכתוב לי למי הוא שייך.");
    } else {
      out.push(`${n} חסר שם באנגלית:* ${ltr(c.currentName)}${c.fullName && c.fullName !== c.currentName ? ` (${ltr(c.fullName)})` : ""}`);
      if (c.crmNames.length) out.push(`שמות ב-CRM: ${c.crmNames.map(ltr).join(", ")}`);
      out.push("👉 לברר עם הטכנאי איך לכתוב את השם שלו באנגלית.");
    }
  });
  out.push("");
  out.push("תודה! 🙏");
  return out.join("\n");
}
