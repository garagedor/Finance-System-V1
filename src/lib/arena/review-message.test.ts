import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReviewMessage, jobLine, shortDate, type ReviewJobView } from "./review-message";
import { sharedDuplicateKeys } from "./job-source";

const plain = (s: string) => s.replace(/‎/g, "");
const job = (p: Partial<ReviewJobView>): ReviewJobView => ({
  id: "665f00000000000000001234", date: "2026-11-27", invoiceNumber: "INV-881", address: "123 Main St, Chicago", payments: [{ method: "Card", amount: 450 }],
  tech: "Adar", location: "Chicago", status: "Closed", profit: 380, deleted: false, ...p,
});

test("job line: date, invoice, address, technician, status, profit and payments; never a customer name/phone field", () => {
  assert.equal(shortDate("2026-11-27"), "27/11");
  assert.equal(plain(jobLine(job({}))), "• 27/11 · חשבונית INV-881 · 123 Main St, Chicago · טכנאי Adar · Closed · רווח $380 · Card $450");
  assert.match(jobLine(job({})), /Chicago‎/); // RTL-safe
  assert.equal(plain(jobLine(job({ invoiceNumber: null, address: null, payments: [] }))), "• 27/11 · ללא חשבונית · טכנאי Adar · Closed · רווח $380");
  assert.match(plain(jobLine(job({ deleted: true }))), /כבר לא קיימת ב-CRM/);
});

test("message: numbered cases with what to do, Hebrew, duplicates say why they were flagged", () => {
  const m = plain(buildReviewMessage([
    { kind: "duplicate_group", technician: "Adar S.", date: "2026-11-27", matchedOn: ["address", "invoice"], jobs: [job({}), job({ id: "665f00000000000000005678" })] },
    { kind: "identity_name", crmName: "Adar K", jobCount: 18, locations: ["Chicago"], jobs: [job({ tech: "Adar K" })] },
    { kind: "display_name", currentName: "אדר", fullName: "אדר שמש", crmNames: ["Adar"] },
  ]));
  assert.match(m, /^🔎 \*בדיקת עבודות ב-CRM\*/);
  assert.match(m, /\*1\. ייתכן שאותה עבודה הוזנה פעמיים\* — Adar S\. · 27\/11/);
  assert.match(m, /למה: אותה כתובת \+ אותו מספר חשבונית/);
  assert.equal((m.match(/• 27\/11 · חשבונית INV-881/g) ?? []).length, 3);
  assert.match(m, /\*2\. שם טכנאי שלא מקושר לאף אחד:\* "Adar K" — 18 עבודות \(Chicago\)/);
  assert.match(m, /…ועוד 17 עבודות/);
  assert.match(plain(buildReviewMessage([{ kind: "identity_name", crmName: "X", jobCount: 2, locations: [], jobs: [job({})] }])), /…ועוד עבודה אחת/);
  assert.match(m, /\*3\. חסר שם באנגלית:\* אדר \(אדר שמש\)/);
  assert.match(m, /תודה! 🙏$/);
});

test("duplicate reason = the hashed keys every job in the group shares", () => {
  const j = (keys: string[]) => ({ id: "x", tech: "A", date: "2026-11-27", status: "Closed", location: "L", profit: 1, dupKeys: keys });
  assert.deepEqual(sharedDuplicateKeys([j(["phone:a", "addr:b", "inv:c"]), j(["phone:a", "addr:b", "inv:z"])]), ["phone", "address"]);
  assert.deepEqual(sharedDuplicateKeys([j(["inv:c"]), j(["inv:c"]), j(["inv:c", "addr:q"])]), ["invoice"]);
  assert.deepEqual(sharedDuplicateKeys([j(["inv:c"])]), []);
});

test("English version: same content, English wording, no right-to-left marks", () => {
  const m = buildReviewMessage([
    { kind: "duplicate_group", technician: "Adar S.", date: "2026-11-27", matchedOn: ["address", "invoice"], jobs: [job({})] },
    { kind: "identity_name", crmName: "Adar K", jobCount: 2, locations: ["Chicago"], jobs: [job({ tech: "Adar K" })] },
    { kind: "display_name", currentName: "אדר", fullName: null, crmNames: ["Adar"] },
  ], { lang: "en" });
  assert.doesNotMatch(m, /\u200E/);
  assert.match(m, /^🔎 \*CRM job check\* — 317 LIVE ARENA\nHi, please check these jobs in the CRM and let me know:/);
  assert.match(m, /\*1\. Same job entered twice\?\* — Adar S\. · 27\/11\nWhy: same address \+ same invoice number/);
  assert.match(m, /• 27\/11 · invoice INV-881 · 123 Main St, Chicago · tech Adar · Closed · profit \$380 · Card \$450/);
  assert.match(m, /\*2\. Technician name not linked to anyone:\* "Adar K" — 2 jobs \(Chicago\)\n.*\n…and 1 more job/);
  assert.match(m, /\*3\. Missing English name:\* אדר/);
  assert.match(m, /Thanks! 🙏$/);
  assert.equal(plain(buildReviewMessage([], {})).split("\n")[0], "🔎 *בדיקת עבודות ב-CRM* — 317 LIVE ARENA"); // Hebrew stays the default
});
