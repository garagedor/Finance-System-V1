/**
 * 317 LIVE ARENA · Hebrew group message for the technicians' WhatsApp group.
 * Generated in the Control Center from the standings it already shows; the
 * owner copies it and pastes it into the group (nothing is sent from here).
 *
 * Owner rules (2026-11-30): POSITIVE mentions only — the top 3 prize places,
 * technicians close to qualifying (with exactly what is missing), the Most
 * Improved leader and the time left. Nobody is named at the bottom of the board,
 * account status is never mentioned, and nothing is final before approval.
 *
 * Dependency-free (runs in the browser and in tests).
 */

export interface GroupMessageRow {
  displayName: string;
  rank: number;
  score: number;
  /** All three performance gates met. */
  eligible: boolean;
  /** Gates met AND the account may hold a prize (absent = eligible). */
  prizeEligible?: boolean;
  qualifyingJobs: number;
  assignedJobs: number;
  closedJobs: number;
  /** Fraction 0..1. */
  closingRate: number;
  /** Dollars. */
  avgTicket: number;
  prizePosition: number | null;
  prizeCents: number;
  wonMostImproved: boolean;
  /** Most Improved gain in score points (null = no baseline). */
  miImprovement?: number | null;
  gates?: { jobs: boolean; avgTicket: boolean; closingRate: boolean };
}

export interface GroupMessageInput {
  /** "live" = the week is running; "closed" = frozen / in review (not approved yet); "approved" = official result. */
  mode: "live" | "closed" | "approved";
  beta: boolean;
  weekStart: string; // YYYY-MM-DD (Monday)
  closesAt: string; // ISO
  now: Date;
  thresholds: { minJobs: number; minAvgTicketCents: number; minClosingRateBp: number };
  rows: GroupMessageRow[];
  /** Link printed at the end (the technician guide / app). */
  link?: string;
  /** How close counts as "close to qualifying". */
  /** How close counts as "close to qualifying": jobs / closes short, or AVG short by at most avgFraction of the minimum. */
  near?: { jobs: number; closes: number; avgFraction: number; max: number };
}

const NEAR_DEFAULT = { jobs: 3, closes: 2, avgFraction: 0.1, max: 6 };
/** Unit conversions only (not business rules): cents per dollar, basis points per percent, basis points per whole. */
const CENTS_PER_DOLLAR = 100;
const BP_PER_PERCENT = 100;
const BP = 10_000;
const MEDALS = ["🥇", "🥈", "🥉"];
const HE_MONTH = ["בינואר", "בפברואר", "במרץ", "באפריל", "במאי", "ביוני", "ביולי", "באוגוסט", "בספטמבר", "באוקטובר", "בנובמבר", "בדצמבר"];

const usd = (cents: number) => `$${Math.round(cents / CENTS_PER_DOLLAR).toLocaleString("en-US")}`;
const pctOf = (bp: number) => bp / BP_PER_PERCENT;
const dollarsOf = (cents: number) => cents / CENTS_PER_DOLLAR;
const score2 = (n: number) => n.toFixed(2);
/** Latin names inside Hebrew (RTL) lines: an invisible LEFT-TO-RIGHT MARK after the name keeps
 *  "Blake R." from showing as ".Blake R" in WhatsApp and other RTL views. */
const LRM = "\u200E";
const nm = (name: string) => `${name}${LRM}`;

/** "23–29 בנובמבר" (or "30 בנובמבר – 6 בדצמבר"). */
export function hebrewWeek(weekStart: string): string {
  const a = new Date(`${weekStart}T12:00:00Z`);
  const b = new Date(a.getTime() + 6 * 86_400_000);
  return a.getUTCMonth() === b.getUTCMonth()
    ? `${a.getUTCDate()}–${b.getUTCDate()} ${HE_MONTH[a.getUTCMonth()]}`
    : `${a.getUTCDate()} ${HE_MONTH[a.getUTCMonth()]} – ${b.getUTCDate()} ${HE_MONTH[b.getUTCMonth()]}`;
}

/** "נשארו 3 ימים ו-5 שעות" / "נשארו 4 שעות" / "נשארו פחות משעה". */
export function hebrewTimeLeft(closesAt: string, now: Date): string {
  const ms = new Date(closesAt).getTime() - now.getTime();
  if (ms <= 0) return "השבוע הסתיים";
  const h = Math.floor(ms / 3_600_000);
  const d = Math.floor(h / 24);
  const hh = h % 24;
  const days = d === 1 ? "יום אחד" : d === 2 ? "יומיים" : `${d} ימים`;
  const hours = hh === 1 ? "שעה אחת" : hh === 2 ? "שעתיים" : `${hh} שעות`;
  if (d === 0 && h === 0) return "נשארה פחות משעה";
  if (d === 0) return `נשארו ${hours}`;
  if (hh === 0) return `נשארו ${days}`;
  return `נשארו ${days} ו-${hours}`;
}

/** Closed jobs still needed to reach the closing-rate minimum, each one a new assigned job.
 *  Same integer formula as tech/views.ts closesNeeded (kept dependency-free here; a test pins them together). */
export function closesNeeded(closed: number, assigned: number, minBp: number): number {
  if (assigned > 0 && closed * BP >= minBp * assigned) return 0;
  if (minBp >= BP) return closed === assigned ? 1 : Number.POSITIVE_INFINITY;
  return Math.max(1, Math.ceil((minBp * assigned - closed * BP) / (BP - minBp)));
}

interface Missing { kind: "jobs" | "closes" | "avg"; text: string; size: number }

/** What a not-yet-qualified technician is missing, if every gap is small. null = not close. */
export function nearMiss(r: GroupMessageRow, t: GroupMessageInput["thresholds"], near = NEAR_DEFAULT): Missing[] | null {
  if (r.eligible) return null;
  const gates = r.gates ?? {
    jobs: r.qualifyingJobs >= t.minJobs,
    avgTicket: r.avgTicket * CENTS_PER_DOLLAR >= t.minAvgTicketCents,
    closingRate: r.closingRate * BP >= t.minClosingRateBp,
  };
  const out: Missing[] = [];
  if (!gates.jobs) {
    const n = t.minJobs - r.qualifyingJobs;
    if (n > near.jobs) return null;
    out.push({ kind: "jobs", size: n, text: n === 1 ? `עוד עבודה אחת (${r.qualifyingJobs}/${t.minJobs})` : `עוד ${n} עבודות (${r.qualifyingJobs}/${t.minJobs})` });
  }
  if (!gates.closingRate) {
    const n = closesNeeded(r.closedJobs, r.assignedJobs, t.minClosingRateBp);
    if (n > near.closes) return null;
    out.push({ kind: "closes", size: n, text: n === 1 ? `עוד סגירה אחת לאחוז סגירה של ${pctOf(t.minClosingRateBp)}%` : `עוד ${n} סגירות לאחוז סגירה של ${pctOf(t.minClosingRateBp)}%` });
  }
  if (!gates.avgTicket) {
    const gap = dollarsOf(t.minAvgTicketCents) - r.avgTicket;
    if (gap > dollarsOf(t.minAvgTicketCents) * near.avgFraction) return null;
    out.push({ kind: "avg", size: gap, text: `ממוצע $${Math.round(r.avgTicket)} — חסרים $${Math.max(1, Math.ceil(gap))} למינימום של $${dollarsOf(t.minAvgTicketCents)}` });
  }
  return out.length ? out : null;
}

export function buildGroupMessage(input: GroupMessageInput): string {
  const { mode, beta, rows, thresholds: t } = input;
  const near = { ...NEAR_DEFAULT, ...input.near };
  const lines: string[] = [];
  const week = hebrewWeek(input.weekStart);
  const final = mode === "approved";

  lines.push(`🏆 *317 LIVE ARENA* — ${mode === "live" ? "עדכון ביניים" : final ? "הזוכים הרשמיים של השבוע" : "השבוע הסתיים"}`);
  lines.push(`📅 שבוע ${week}`);
  if (beta) lines.push("🧪 שבוע LIVE BETA — ללא פרסים כספיים");
  if (mode === "live") lines.push(`⏳ ${hebrewTimeLeft(input.closesAt, input.now)}`);
  lines.push("");

  const places = rows.filter((r) => r.prizePosition !== null).sort((a, b) => (a.prizePosition ?? 0) - (b.prizePosition ?? 0));
  const prizeWord = final ? "" : beta ? "פרס משוער" : "פרס אפשרי";
  if (places.length) {
    lines.push(final ? "*🎉 מזל טוב לזוכים!*" : mode === "live" ? "*🔝 הטופ 3 כרגע (מבין הזכאים):*" : "*🔝 הטופ 3 (ממתין לאישור):*");
    for (const r of places.slice(0, 3)) {
      const medal = MEDALS[(r.prizePosition ?? 1) - 1] ?? "🏅";
      lines.push(`${medal} ${nm(r.displayName)} — ציון ${score2(r.score)}${r.prizeCents ? ` — ${prizeWord ? `${prizeWord} ` : ""}${usd(r.prizeCents)}` : ""}`);
    }
  } else {
    lines.push(mode === "live" ? "*🔝 עדיין אף אחד לא עומד בכל שלושת התנאים — המקום הראשון פתוח!*" : "*השבוע אף אחד לא עמד בכל שלושת התנאים.*");
  }

  const mi = rows.find((r) => r.wonMostImproved);
  if (mi) {
    lines.push("");
    const gain = mi.miImprovement != null ? ` (+${mi.miImprovement.toFixed(1)} נקודות)` : "";
    lines.push(`🚀 *המשתפר ביותר${mode === "live" ? " כרגע" : ""}:* ${nm(mi.displayName)}${gain}${mi.prizeCents ? ` — ${final ? "" : beta ? "פרס משוער " : "פרס אפשרי "}${usd(mi.prizeCents)}` : ""}`);
  }

  if (mode === "live") {
    const close = rows
      .map((r) => ({ r, miss: nearMiss(r, t, near) }))
      .filter((x): x is { r: GroupMessageRow; miss: Missing[] } => x.miss !== null)
      .sort((a, b) => a.miss.length - b.miss.length || a.r.rank - b.r.rank)
      .slice(0, near.max);
    if (close.length) {
      lines.push("");
      lines.push("*🔥 קרובים לזכאות:*");
      for (const { r, miss } of close) lines.push(`• ${nm(r.displayName)} — ${miss.map((m) => m.text).join(" + ")}`);
    }
  }

  lines.push("");
  lines.push(`📌 תנאי זכאות: ${t.minJobs} עבודות · ממוצע $${dollarsOf(t.minAvgTicketCents)} · ${pctOf(t.minClosingRateBp)}% סגירה`);
  if (mode === "live") lines.push("המספרים זמניים ומתעדכנים בזמן אמת. אין זכייה סופית עד סוף השבוע ואישור ההנהלה. בהצלחה לכולם! 💪");
  else if (mode === "closed") lines.push("התוצאות זמניות וממתינות לבדיקה ולאישור ההנהלה.");
  else lines.push(beta ? "תודה לכולם על ההשתתפות! 💪" : "התשלום יטופל בנפרד על ידי המשרד. תודה לכולם, נתראה בשבוע הבא! 💪");
  if (input.link) lines.push(`👉 ${input.link}`);
  return lines.join("\n");
}
