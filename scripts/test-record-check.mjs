#!/usr/bin/env node
// scripts/test-record-check.mjs
//
// Tests for scripts/record-check.mjs (2026-12-07), plus a guard on the
// workflows themselves: no scheduled workflow may open a GitHub issue (that
// emails Susan), and every scheduled workflow must hand its results to the
// record-status job, so the daily brief can see them.
//
// Runs with plain node and git; no network, no dependencies.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reasonFrom, resultsFromNeeds, mergeChecks, BRANCH, FILE, GRACE_HOURS } from "./record-check.mjs";

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log("  ok  " + name);
  } catch (err) {
    failures++;
    console.error("  FAIL " + name + "\n       " + err.message);
  }
}

console.log("record-check.mjs");

test("reasonFrom picks the line that names the failure", () => {
  const out = "fetching...\nchecked 4 pages\nFAILED: about.html does not match the repo\nsee docs";
  assert.equal(reasonFrom(out, 1), "FAILED: about.html does not match the repo");
});

test("reasonFrom falls back to the last line, and to the exit code", () => {
  assert.equal(reasonFrom("one\ntwo\n\n", 1), "two");
  assert.equal(reasonFrom("", 3), "exited with code 3");
});

test("reasonFrom strips annotations and caps the length", () => {
  assert.equal(reasonFrom("::error::Backup ABORTED: empty response", 1), "Backup ABORTED: empty response");
  const long = reasonFrom("ERROR " + "x".repeat(500), 1);
  assert.ok(long.length <= 240, "reason too long: " + long.length);
});

const report = (check, result, reason = "", every = 24) => JSON.stringify({ check, result, reason, every_hours: every });

test("resultsFromNeeds reads every report output and skips skipped jobs", () => {
  const r = resultsFromNeeds({
    checks: { result: "success", outputs: { report_a: report("a", "pass"), report_b: report("b", "fail", "drift"), job_status: "success" } },
    other: { result: "skipped", outputs: {} },
  });
  assert.deepEqual(r.map((x) => [x.check, x.result]), [["a", "pass"], ["b", "fail"]]);
});

test("a job that died before its check ran is recorded under its fallback name", () => {
  const r = resultsFromNeeds({ backup: { result: "success", outputs: { check: "backup", every_hours: "24", job_status: "failure" } } });
  assert.equal(r.length, 1);
  assert.equal(r[0].check, "backup");
  assert.equal(r[0].result, "fail");
  assert.match(r[0].reason, /before its check ran/);
});

test("a passing check followed by a failed push is a fail, not a pass", () => {
  const r = resultsFromNeeds({ backup: { result: "success", outputs: { report: report("backup", "pass"), job_status: "failure" } } });
  assert.equal(r[0].result, "fail");
  assert.match(r[0].reason, /later step failed/);
});

test("a failing check keeps its own reason when the job also failed", () => {
  const r = resultsFromNeeds({ x: { result: "success", outputs: { report: report("x", "fail", "stale by 3 days"), job_status: "failure" } } });
  assert.equal(r[0].reason, "stale by 3 days");
});

test("cancelled runs are recorded as cancelled", () => {
  const r = resultsFromNeeds({ x: { result: "cancelled", outputs: { report: report("x", "pass") } } });
  assert.equal(r[0].result, "cancelled");
});

test("mergeChecks keeps other checks, adds history and a staleness limit", () => {
  const meta = { repo: "o/r", now: "2026-12-07T18:00:00.000Z", event: "schedule", workflow: "W", sha: "abcdef123", runUrl: "u" };
  let doc = mergeChecks(null, [{ check: "a", result: "pass", every_hours: 24, job: "j" }], meta);
  doc = mergeChecks(doc, [{ check: "b", result: "fail", reason: "why", every_hours: 168, job: "k" }], { ...meta, now: "2026-12-08T18:00:00.000Z" });
  doc = mergeChecks(doc, [{ check: "a", result: "fail", reason: "broke", every_hours: 24, job: "j" }], { ...meta, now: "2026-12-09T18:00:00.000Z" });
  assert.deepEqual(Object.keys(doc.checks), ["a", "b"]);
  assert.equal(doc.checks.a.result, "fail");
  assert.equal(doc.checks.a.last_pass_at, "2026-12-07T18:00:00.000Z");
  assert.equal(doc.checks.a.history.length, 2);
  assert.equal(doc.checks.b.stale_after_hours, 168 + GRACE_HOURS);
  assert.equal(doc.checks.a.commit, "abcdef1");
  assert.equal(doc.updated_at, "2026-12-09T18:00:00.000Z");
});

// End to end against a throwaway bare repo: first write creates the orphan
// branch without touching main, a second write merges into it.
test("record mode writes checks.json to the check-status branch only", () => {
  const sh = (args, cwd, env = {}) =>
    execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  const root = mkdtempSync(join(tmpdir(), "record-check-test-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  sh(["git", "init", "--quiet", "--bare", "-b", "main", origin], root);
  sh(["git", "clone", "--quiet", origin, work], root);
  const id = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  sh(["git", ...id, "commit", "--quiet", "--allow-empty", "-m", "init"], work);
  sh(["git", "push", "--quiet", "origin", "HEAD:main"], work);
  const script = new URL("./record-check.mjs", import.meta.url).pathname;
  const env = (needs, now) => ({
    NEEDS: JSON.stringify(needs),
    RECORD_NOW: now,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_WORKFLOW: "Test",
    GITHUB_SHA: "1234567890",
    GITHUB_RUN_ID: "42",
    RECORD_CHECK_ALLOW_LOCAL: "1",
  });
  sh(["node", script, "record"], work, env({ j: { result: "success", outputs: { report: report("a", "pass"), job_status: "success" } } }, "2026-12-07T18:00:00Z"));
  sh(["node", script, "record"], work, env({ j: { result: "success", outputs: { report: report("b", "fail", "nope", 168), job_status: "success" } } }, "2026-12-07T19:00:00Z"));
  const doc = JSON.parse(sh(["git", "--git-dir", origin, "show", `${BRANCH}:${FILE}`], root));
  assert.deepEqual(Object.keys(doc.checks), ["a", "b"]);
  assert.equal(doc.checks.b.reason, "nope");
  const mainFiles = sh(["git", "--git-dir", origin, "ls-tree", "--name-only", "main"], root).trim();
  assert.equal(mainFiles, "", "main must not change");
  const branchFiles = sh(["git", "--git-dir", origin, "ls-tree", "--name-only", BRANCH], root).trim().split("\n").sort();
  assert.deepEqual(branchFiles, ["README.md", "checks.json"]);
  const parents = sh(["git", "--git-dir", origin, "rev-list", "--count", BRANCH], root).trim();
  assert.equal(parents, "2", "second write should build on the first");
});

// Guard the wiring, so an issue-opening or email-sending step can't creep
// back into a scheduled workflow, and nothing scheduled goes unrecorded.
test("scheduled workflows open no issues and all hand results to record-status", () => {
  const dir = ".github/workflows";
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const yml = readFileSync(join(dir, f), "utf8");
    const code = yml.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    if (!/^\s*schedule:/m.test(code)) continue;
    assert.ok(!/gh issue (create|comment)|issues\.create(Comment)?\b|issues: write/.test(code),
      `${f} still opens or comments on GitHub issues, which emails Susan. Report through scripts/record-check.mjs instead.`);
    assert.ok(/record-check\.mjs record/.test(code), `${f} is scheduled but has no record-status job, so the daily brief cannot see it.`);
    // Every job that produces a report must be listed in record-status needs.
    const recordNeeds = (/record-status:[\s\S]*?needs:\s*\[([^\]]*)\]/.exec(code) || [])[1];
    assert.ok(recordNeeds, `${f}: record-status must list its jobs as needs: [a, b]`);
    const listed = new Set(recordNeeds.split(",").map((s) => s.trim()).filter(Boolean));
    const jobsBlock = code.slice(code.search(/^jobs:/m));
    const jobIds = [...jobsBlock.matchAll(/^  ([a-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
    for (let i = 0; i < jobIds.length; i++) {
      const start = jobsBlock.indexOf(`\n  ${jobIds[i]}:`);
      const end = i + 1 < jobIds.length ? jobsBlock.indexOf(`\n  ${jobIds[i + 1]}:`) : jobsBlock.length;
      const body = jobsBlock.slice(start, end);
      if (/^\s+report[a-z0-9_]*:/m.test(body)) {
        assert.ok(listed.has(jobIds[i]), `${f}: job ${jobIds[i]} reports a check but is not in record-status needs.`);
        assert.ok(/job_status:/.test(body), `${f}: job ${jobIds[i]} must expose job_status so a failed later step is recorded.`);
      }
    }
  }
});

if (failures) {
  console.error(`\n${failures} record-check test(s) failed.`);
  process.exit(1);
}
console.log("record-check: all tests passed.");
