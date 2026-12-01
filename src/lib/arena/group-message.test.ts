import { test } from "node:test";
import assert from "node:assert/strict";
import { closesNeeded as viewsClosesNeeded } from "./tech/views";
import { buildGroupMessage, closesNeeded, hebrewTimeLeft, hebrewWeek, nearMiss, type GroupMessageInput, type GroupMessageRow } from "./group-message";

const T = { minJobs: 18, minAvgTicketCents: 40000, minClosingRateBp: 4000 };
const row = (p: Partial<GroupMessageRow> & { displayName: string; rank: number }): GroupMessageRow => ({
  score: 80, eligible: false, qualifyingJobs: 20, assignedJobs: 20, closedJobs: 10, closingRate: 0.5, avgTicket: 500,
  prizePosition: null, prizeCents: 0, wonMostImproved: false, miImprovement: null, ...p,
});
const plain = (m: string) => m.replace(/\u200E/g, "");
const base = (rows: GroupMessageRow[], mode: GroupMessageInput["mode"] = "live"): GroupMessageInput => ({
  mode, beta: false, weekStart: "2026-11-23", closesAt: "2026-11-30T04:59:59Z", now: new Date("2026-11-27T01:00:00Z"), thresholds: T, rows,
});

test("week label and time left in Hebrew", () => {
  assert.equal(hebrewWeek("2026-11-23"), "23–29 בנובמבר");
  assert.equal(hebrewWeek("2026-11-30"), "30 בנובמבר – 6 בדצמבר");
  assert.equal(hebrewTimeLeft("2026-11-30T05:00:00Z", new Date("2026-11-27T00:00:00Z")), "נשארו 3 ימים ו-5 שעות");
  assert.equal(hebrewTimeLeft("2026-11-30T05:00:00Z", new Date("2026-11-29T00:00:00Z")), "נשארו יום אחד ו-5 שעות");
  assert.equal(hebrewTimeLeft("2026-11-30T05:00:00Z", new Date("2026-11-30T01:00:00Z")), "נשארו 4 שעות");
  assert.equal(hebrewTimeLeft("2026-11-30T05:00:00Z", new Date("2026-11-30T06:00:00Z")), "השבוע הסתיים");
});

test("closes needed matches the closing-rate definition (closed ÷ assigned)", () => {
  assert.equal(closesNeeded(9, 24, 4000), 1); // 10/25 = 40%
  assert.equal(closesNeeded(10, 24, 4000), 0);
  assert.equal(closesNeeded(7, 20, 4000), 2); // 9/22 = 40.9%
  for (const bp of [3000, 4000, 4500, 5000]) for (let a = 0; a <= 40; a++) for (let c = 0; c <= a; c++)
    assert.equal(closesNeeded(c, a, bp), viewsClosesNeeded(c, a, bp), `c=${c} a=${a} bp=${bp}`);
});

test("near miss: only small gaps, exact wording", () => {
  assert.equal(nearMiss(row({ displayName: "A", rank: 1, qualifyingJobs: 16, assignedJobs: 16, closedJobs: 9 }), T), null); // short on jobs: never listed
  assert.equal(nearMiss(row({ displayName: "B", rank: 1, qualifyingJobs: 10, assignedJobs: 10 }), T), null); // 8 short
  assert.deepEqual(nearMiss(row({ displayName: "C", rank: 1, closedJobs: 7, closingRate: 0.35 }), T)?.map((m) => m.text), ["עוד 2 סגירות לאחוז סגירה של 40%"]);
  assert.deepEqual(nearMiss(row({ displayName: "D", rank: 1, avgTicket: 372 }), T)?.map((m) => m.text), ["ממוצע $372 — חסרים $28 למינימום של $400"]);
  assert.equal(nearMiss(row({ displayName: "E", rank: 1, avgTicket: 300 }), T), null);
  assert.equal(nearMiss(row({ displayName: "F", rank: 1, eligible: true }), T), null);
});

test("live message: top 3 with potential prizes, Most Improved, near-qualifiers; no bottom of the board", () => {
  const rows = [
    row({ displayName: "Tyler B.", rank: 1, score: 150, qualifyingJobs: 9, assignedJobs: 9 }), // 9 short: not mentioned
    row({ displayName: "Jordan B.", rank: 2, score: 133.34, eligible: true, prizePosition: 1, prizeCents: 55000 }),
    row({ displayName: "Ava T.", rank: 3, score: 127.28, eligible: true, prizePosition: 2, prizeCents: 40000 }),
    row({ displayName: "Sofia R.", rank: 4, score: 104, eligible: true, prizePosition: 3, prizeCents: 30000 }),
    row({ displayName: "Liam F.", rank: 6, score: 87.5, qualifyingJobs: 16, assignedJobs: 16, closedJobs: 7 }),
    row({ displayName: "Ethan C.", rank: 8, score: 82, eligible: true, wonMostImproved: true, prizeCents: 25000, miImprovement: 56.25 }),
    row({ displayName: "Ryan H.", rank: 14, score: 60, qualifyingJobs: 4, assignedJobs: 4, closedJobs: 1, closingRate: 0.25, avgTicket: 200 }),
  ];
  const raw = buildGroupMessage(base(rows));
  assert.match(raw, /Jordan B\.\u200E — ציון/); // LRM keeps the period after a Latin name in RTL
  const m = plain(raw);
  assert.match(m, /עדכון ביניים/);
  assert.match(m, /שבוע 23–29 בנובמבר/);
  assert.match(m, /נשארו 3 ימים ו-3 שעות/);
  assert.match(m, /🥇 Jordan B\. — ציון 133\.34 — פרס אפשרי \$550/);
  assert.match(m, /🥉 Sofia R\. — ציון 104\.00 — פרס אפשרי \$300/);
  assert.match(m, /המשתפר ביותר כרגע:\* Ethan C\. \(\+56\.3 נקודות\) — פרס אפשרי \$250/);
  assert.doesNotMatch(m, /Liam F\./); // short on jobs: not listed
  assert.doesNotMatch(m, /עבודות|עבודה/); // no job counts or job mentions anywhere
  assert.match(m, /📌 תנאי זכאות: ממוצע \$400 · 40% סגירה/);
  assert.doesNotMatch(m, /Ryan H\./);
  assert.doesNotMatch(m, /Tyler B\./);
  assert.match(m, /אין זכייה סופית עד סוף השבוע ואישור ההנהלה/);
});

test("approved message: official winners, payment by the office, no 'potential' wording or countdown", () => {
  const m = plain(buildGroupMessage(base([
    row({ displayName: "Jordan B.", rank: 1, score: 133.34, eligible: true, prizePosition: 1, prizeCents: 55000 }),
    row({ displayName: "Ava T.", rank: 2, score: 120, eligible: true, prizePosition: 2, prizeCents: 40000 }),
  ], "approved")));
  assert.match(m, /הזוכים הרשמיים/);
  assert.match(m, /🥇 Jordan B\. — ציון 133\.34 — \$550/);
  assert.doesNotMatch(m, /אפשרי|נשארו|קרובים לזכאות/);
  assert.match(m, /התשלום יטופל בנפרד על ידי המשרד/);
});

test("closed (not approved) week and nobody qualified", () => {
  const closed = buildGroupMessage(base([row({ displayName: "A", rank: 1 })], "closed"));
  assert.match(closed, /השבוע הסתיים/);
  assert.match(closed, /אף אחד לא עמד בכל שלושת התנאים/);
  assert.match(closed, /ממתינות לבדיקה ולאישור/);
  const live = buildGroupMessage(base([]));
  assert.match(live, /המקום הראשון פתוח/);
});

test("beta weeks say no cash prizes", () => {
  const m = plain(buildGroupMessage({ ...base([row({ displayName: "J", rank: 1, eligible: true, prizePosition: 1, prizeCents: 55000 })]), beta: true }));
  assert.match(m, /LIVE BETA — ללא פרסים כספיים/);
  assert.match(m, /פרס משוער \$550/);
});
