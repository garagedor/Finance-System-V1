// Spec §14 items 14 and 15: unauthorized users cannot verify jobs or read the
// history. The API applies missingVerifyPermission (one rule) to every
// verification action; this pins the rule and that every handler applies it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { missingVerifyPermission } from "./job-revision.ts";

const route = readFileSync(new URL("../app/api/jobs/route.ts", import.meta.url).pathname, "utf8");

test("14. without the permission nobody can daily-, weekly- or bulk-verify", () => {
  assert.equal(missingVerifyPermission([], "daily"), "crm:jobs:verify_daily");
  assert.equal(missingVerifyPermission(["crm:jobs:edit", "crm:jobs:view"], "daily"), "crm:jobs:verify_daily");
  assert.equal(missingVerifyPermission(["crm:jobs:verify_daily"], "weekly"), "crm:jobs:approve");
  assert.equal(missingVerifyPermission(["crm:jobs:verify_bulk"], "bulk-weekly"), "crm:jobs:approve",
    "bulk weekly writes the V, so it also needs Approve jobs");
  assert.equal(missingVerifyPermission(["crm:jobs:approve"], "bulk-weekly"), "crm:jobs:verify_bulk");
  assert.equal(missingVerifyPermission(null, "daily"), "crm:jobs:verify_daily");
  assert.equal(missingVerifyPermission(["crm:jobs:verify_daily"], "daily"), null);
  assert.equal(missingVerifyPermission(["crm:jobs:verify_bulk", "crm:jobs:approve"], "bulk-weekly"), null);
});

test("15. the history needs its own permission", () => {
  assert.equal(missingVerifyPermission(["crm:jobs:view", "crm:jobs:edit", "crm:jobs:approve"], "history"), "crm:jobs:history");
  assert.equal(missingVerifyPermission(["crm:jobs:history"], "history"), null);
});

test("every verification entry point checks the session and the rule before acting", () => {
  // PATCH (daily / weekly / bulk): one gate, before any action runs.
  const patch = route.slice(route.indexOf("export async function PATCH"));
  const gate = patch.indexOf("missingVerifyPermission(session.permissions, action === 'undo-daily' ? 'daily' : action)");
  assert.ok(patch.indexOf("await readSession()") >= 0 && gate > 0, "PATCH reads the session and applies the rule");
  for (const call of ["verifyDaily(", "unverifyDaily(", "setWeekly(", "bulkWeeklyVerify("]) {
    assert.ok(patch.indexOf(call) > gate, `${call} runs only after the permission gate`);
  }
  // GET history and bulk preview.
  const get = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function PUT"));
  assert.ok(get.indexOf("missingVerifyPermission(session.permissions, 'history')") < get.indexOf("jobHistory("));
  assert.ok(get.indexOf("missingVerifyPermission(session.permissions, 'bulk-weekly')") < get.indexOf("bulkWeeklyCandidates(await jobCtx()"));
  // PUT: the V via the approvals list needs Approve jobs and only the user's own name.
  const put = route.slice(route.indexOf("export async function PUT"), route.indexOf("export async function POST"));
  assert.match(put, /hasPermission\(session, 'crm:jobs:approve'\)/);
  assert.match(put, /You can only add or remove your own approval/);
  // Writes never accept verification metadata from the browser.
  assert.match(put, /stripProtected\(body\)/);
});
