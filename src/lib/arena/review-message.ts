/**
 * 317 LIVE ARENA · WhatsApp message (Hebrew or English) for an employee who must check jobs in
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

export type ReviewMessageLang = "he" | "en";
const MATCH: Record<ReviewMessageLang, Record<"phone" | "address" | "invoice", string>> = {
  he: { phone: "אותו טלפון של לקוח", address: "אותה כתובת", invoice: "אותו מספר חשבונית" },
  en: { phone: "same customer phone", address: "same address", invoice: "same invoice number" },
};
/** Every fixed phrase, per language. */
const T = {
  he: {
    deleted: (id: string) => `• עבודה ${ltr(id)} — כבר לא קיימת ב-CRM`, invoice: (n: string) => `חשבונית ${ltr(n)}`, noInvoice: "ללא חשבונית",
    tech: (t: string) => `טכנאי ${ltr(t)}`, profit: (p: string) => `רווח ${p}`,
    title: "🔎 *בדיקת עבודות ב-CRM* — 317 LIVE ARENA", greeting: "היי, נא לבדוק את העבודות הבאות ב-CRM ולעדכן אותי:",
    dup: "ייתכן שאותה עבודה הוזנה פעמיים", why: "למה: ", dupDo: "👉 אם זו אותה עבודה — למחוק או לתקן את הכפולה. אם אלו עבודות שונות — לכתוב לי.",
    ident: "שם טכנאי שלא מקושר לאף אחד:", jobs: (n: number) => `${n} עבודות`, moreOne: "…ועוד עבודה אחת", more: (n: number) => `…ועוד ${n} עבודות`,
    identDo: "👉 של מי השם הזה? לתקן את שם הטכנאי בעבודות, או לכתוב לי למי הוא שייך.",
    disp: "חסר שם באנגלית:", crmNames: "שמות ב-CRM: ", dispDo: "👉 לברר עם הטכנאי איך לכתוב את השם שלו באנגלית.", thanks: "תודה! 🙏",
  },
  en: {
    deleted: (id: string) => `• Job ${id} — no longer in the CRM`, invoice: (n: string) => `invoice ${n}`, noInvoice: "no invoice",
    tech: (t: string) => `tech ${t}`, profit: (p: string) => `profit ${p}`,
    title: "🔎 *CRM job check* — 317 LIVE ARENA", greeting: "Hi, please check these jobs in the CRM and let me know:",
    dup: "Same job entered twice?", why: "Why: ", dupDo: "👉 If it is the same job, delete or fix the extra one. If they are different jobs, let me know.",
    ident: "Technician name not linked to anyone:", jobs: (n: number) => (n === 1 ? "1 job" : `${n} jobs`), moreOne: "…and 1 more job", more: (n: number) => `…and ${n} more jobs`,
    identDo: "👉 Whose name is this? Fix the technician name on the jobs, or tell me who it belongs to.",
    disp: "Missing English name:", crmNames: "CRM names: ", dispDo: "👉 Ask the technician how to spell their name in English.", thanks: "Thanks! 🙏",
  },
} as const;

export function jobLine(j: ReviewJobView, lang: ReviewMessageLang = "he"): string {
  const t = T[lang];
  const x = lang === "he" ? ltr : (v: string) => v; // the mark is only needed inside Hebrew (RTL) text
  if (j.deleted) return t.deleted(j.id.slice(-6));
  const parts = [shortDate(j.date)];
  parts.push(j.invoiceNumber ? t.invoice(j.invoiceNumber) : t.noInvoice);
  if (j.address) parts.push(x(j.address));
  if (j.tech) parts.push(t.tech(j.tech));
  if (j.status) parts.push(x(j.status));
  if (j.profit !== null) parts.push(t.profit(usd(j.profit)));
  if (j.payments.length) parts.push(j.payments.map((p) => `${x(p.method)} ${usd(p.amount)}`).join(" + "));
  return `• ${parts.join(" · ")}`;
}

export function buildReviewMessage(cases: ReviewMessageCase[], opts: { greeting?: string; lang?: ReviewMessageLang } = {}): string {
  const lang = opts.lang ?? "he";
  const t = T[lang];
  const x = lang === "he" ? ltr : (v: string) => v;
  const out: string[] = [];
  out.push(t.title);
  out.push(opts.greeting ?? t.greeting);
  cases.forEach((c, i) => {
    out.push("");
    const n = `*${i + 1}.`;
    if (c.kind === "duplicate_group") {
      out.push(`${n} ${t.dup}* — ${x(c.technician)} · ${shortDate(c.date)}`);
      if (c.matchedOn.length) out.push(`${t.why}${c.matchedOn.map((m) => MATCH[lang][m]).join(" + ")}`);
      for (const j of c.jobs) out.push(jobLine(j, lang));
      out.push(t.dupDo);
    } else if (c.kind === "identity_name") {
      out.push(`${n} ${t.ident}* "${x(c.crmName)}" — ${t.jobs(c.jobCount)}${c.locations.length ? ` (${c.locations.map(x).join(", ")})` : ""}`);
      for (const j of c.jobs) out.push(jobLine(j, lang));
      if (c.jobCount > c.jobs.length) { const more = c.jobCount - c.jobs.length; out.push(more === 1 ? t.moreOne : t.more(more)); }
      out.push(t.identDo);
    } else {
      out.push(`${n} ${t.disp}* ${x(c.currentName)}${c.fullName && c.fullName !== c.currentName ? ` (${x(c.fullName)})` : ""}`);
      if (c.crmNames.length) out.push(`${t.crmNames}${c.crmNames.map(x).join(", ")}`);
      out.push(t.dispDo);
    }
  });
  out.push("");
  out.push(t.thanks);
  return out.join("\n");
}
