#!/usr/bin/env node
// scripts/record-check.mjs
// version: 1
//
// Where scheduled checks report, instead of Susan's inbox (2026-12-07).
//
// WHY: every scheduled check in this repo used to tell people it had failed
// in one of two ways: a red run (GitHub emails that) or a tracking issue
// (GitHub emails that too). Susan asked for no more emails from checks:
// "they should ping you and you make updates and changes after we've
// decided". The daily sites brief (a Claude routine) now reads the results
// instead, from one small public file:
//
//   branch check-status, file checks.json
//   https://raw.githubusercontent.com/snesbitt/<repo>/check-status/checks.json
//
// The branch is never deployed and never merged into main. Only this
// script writes it, and only from a separate `record-status` job: the jobs
// that check stay read-only (portfolio hard rule 2: a job that writes is
// never a job that checks). The file holds a check name, pass or fail, one
// short reason line, times and a link to the run. No logs, no data.
//
// Real breakage is not hidden. Tests on a push or pull request still fail
// red as before, so a broken change cannot merge quietly. Scheduled runs
// stay green and write "fail" here instead, and the brief reports it. A
// check that stops reporting at all shows up too: every entry carries
// stale_after_hours, and an older checked_at means the check did not run.
//
// Two modes:
//
//   node scripts/record-check.mjs run --check NAME --every HOURS -- CMD ARGS...
//     Runs CMD, streams its output as normal, and writes step outputs:
//       result=pass|fail   reason=<one line>   report=<JSON for the recorder>
//     Exits with CMD's own exit code, so the step still fails when the
//     check fails. Pair it with continue-on-error so the RUN stays green.
//
//   node scripts/record-check.mjs record
//     For the record-status job. Reads NEEDS (toJSON(needs)), collects every
//     job output whose name starts with "report", and writes them into
//     checks.json on the check-status branch, retrying if another run
//     pushed first. Always exits 0: a failure to record must not send the
//     email this exists to stop. A missed write shows as a stale entry.
//
// Node 18+, no dependencies.

import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BRANCH = "check-status";
export const FILE = "checks.json";
export const HISTORY_LENGTH = 14;
// GitHub starts scheduled runs late, 4 to 15 hours in November and December
// 2026, so a check counts as silent only after its cadence plus a day.
export const GRACE_HOURS = 24;
const REASON_MAX = 240;

// ---------------------------------------------------------------- reasons

// Pick the one line that best says why a check failed: the first line that
// names a failure, else the last non-empty line. Annotation prefixes are
// dropped, and the line is cut to REASON_MAX characters.
export function reasonFrom(output, code) {
  const lines = String(output || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").replace(/^::(error|warning)[^:]*::/, "").trim())
    .filter(Boolean);
  const named = lines.find((l) => /(FAIL|ABORT|ERROR|error:|refus|missing|stale|drift|not match|older than|days old)/i.test(l));
  let line = named || lines[lines.length - 1] || `exited with code ${code}`;
  line = line.replace(/\s+/g, " ");
  return line.length > REASON_MAX ? line.slice(0, REASON_MAX - 1) + "…" : line;
}

function setOutput(key, value) {
  const file = process.env.GITHUB_OUTPUT;
  const line = `${key}=${String(value).replace(/\r?\n/g, " ")}\n`;
  if (file) appendFileSync(file, line);
  else process.stdout.write(`[output] ${line}`);
}

function parseRunArgs(argv) {
  const sep = argv.indexOf("--");
  if (sep === -1 || sep === argv.length - 1) throw new Error("usage: record-check.mjs run --check NAME --every HOURS -- CMD ARGS...");
  const opts = argv.slice(0, sep);
  const cmd = argv.slice(sep + 1);
  const get = (flag) => {
    const i = opts.indexOf(flag);
    return i === -1 ? undefined : opts[i + 1];
  };
  const check = get("--check");
  const every = Number(get("--every"));
  if (!check || !/^[a-z0-9][a-z0-9-]*$/.test(check)) throw new Error("--check must be a lower-case-hyphenated name");
  if (!Number.isFinite(every) || every <= 0) throw new Error("--every must be a number of hours");
  return { check, every, cmd };
}

async function runMode(argv) {
  const { check, every, cmd } = parseRunArgs(argv);
  const tail = [];
  const keep = (chunk) => {
    for (const l of chunk.toString().split(/\r?\n/)) {
      tail.push(l);
      if (tail.length > 400) tail.shift();
    }
  };
  const code = await new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: ["inherit", "pipe", "pipe"], env: process.env });
    child.stdout.on("data", (c) => { process.stdout.write(c); keep(c); });
    child.stderr.on("data", (c) => { process.stderr.write(c); keep(c); });
    child.on("error", (err) => { keep(Buffer.from("could not start " + cmd[0] + ": " + err.message)); resolve(127); });
    child.on("close", (c, signal) => resolve(c === null ? (signal ? 128 : 1) : c));
  });
  const result = code === 0 ? "pass" : "fail";
  const reason = result === "pass" ? "" : reasonFrom(tail.join("\n"), code);
  setOutput("result", result);
  setOutput("reason", reason);
  setOutput("report", JSON.stringify({ check, result, reason, every_hours: every }));
  process.exit(code);
}

// ---------------------------------------------------------------- record

// Turn the needs context into a list of results to record.
// A job may carry several report* outputs (one per check step) plus:
//   job_status  ${{ job.status }} from a last `if: always()` step
//   check, every_hours  fallback name, used when the job died before any
//                       check step ran (setup or install failed)
export function resultsFromNeeds(needs) {
  const out = [];
  for (const [jobId, job] of Object.entries(needs || {})) {
    if (!job || job.result === "skipped") continue;
    const outputs = job.outputs || {};
    const reports = [];
    for (const [key, value] of Object.entries(outputs)) {
      if (!key.startsWith("report") || !value) continue;
      try {
        const r = JSON.parse(value);
        if (r && r.check && (r.result === "pass" || r.result === "fail")) reports.push({ ...r, job: jobId });
      } catch {
        // not a report; ignore
      }
    }
    const status = outputs.job_status || job.result;
    if (job.result === "cancelled" || status === "cancelled") {
      for (const r of reports) out.push({ ...r, result: "cancelled", reason: "the run was cancelled" });
      continue;
    }
    if (status !== "success" && status !== "failure") continue;
    if (status === "failure") {
      if (reports.length === 0) {
        if (outputs.check) {
          out.push({
            check: outputs.check,
            job: jobId,
            result: "fail",
            reason: "the job failed before its check ran (checkout, setup or install). See the run.",
            every_hours: Number(outputs.every_hours) || 24,
          });
        }
        continue;
      }
      // Every check step passed but the job still failed: a later step
      // (commit, push, pull request) broke. Pin it on the job's last check.
      if (reports.every((r) => r.result === "pass")) {
        const last = reports[reports.length - 1];
        last.result = "fail";
        last.reason = "the check passed but a later step failed (for example the commit, push or pull request). See the run.";
      }
    }
    out.push(...reports);
  }
  return out;
}

// Merge results into the existing file. Pure, so it is testable.
export function mergeChecks(existing, results, meta) {
  const doc = existing && typeof existing === "object" && existing.checks ? existing : { checks: {} };
  doc.schema = 1;
  doc.repo = meta.repo;
  doc.how_to_read =
    "One entry per scheduled or main-branch check. result is pass, fail or cancelled. " +
    "If now minus checked_at is more than stale_after_hours, the check has not reported: treat that as a problem too. " +
    "Written by scripts/record-check.mjs on main; never edit by hand.";
  for (const r of results) {
    const prev = doc.checks[r.check] || {};
    const history = Array.isArray(prev.history) ? prev.history.slice() : [];
    history.unshift({ at: meta.now, result: r.result });
    const every = Number(r.every_hours) || Number(prev.every_hours) || 24;
    const lastPass = r.result === "pass" ? meta.now : prev.last_pass_at || null;
    doc.checks[r.check] = {
      result: r.result,
      reason: r.result === "pass" ? "" : r.reason || "",
      checked_at: meta.now,
      every_hours: every,
      stale_after_hours: every + GRACE_HOURS,
      last_pass_at: lastPass,
      trigger: meta.event,
      workflow: meta.workflow,
      job: r.job,
      commit: meta.sha ? meta.sha.slice(0, 7) : null,
      run_url: meta.runUrl || null,
      history: history.slice(0, HISTORY_LENGTH),
    };
  }
  doc.checks = Object.fromEntries(Object.entries(doc.checks).sort(([a], [b]) => a.localeCompare(b)));
  doc.updated_at = meta.now;
  return doc;
}

const README = `# check-status

This branch holds one file, \`checks.json\`: the latest result of each
scheduled or main-branch check in this repo. It is written by
\`scripts/record-check.mjs\` (on \`main\`) from a separate \`record-status\`
job, so the checks themselves stay read-only.

It exists so checks report to the daily sites brief instead of emailing
anyone. Never merge this branch into \`main\` and never edit it by hand.
`;

function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
}

// Works in the record-status job's own checkout, which is thrown away after
// the job. No git worktree: actions/checkout may scope its push credential
// to the main working tree only. Node has already loaded this script, so
// switching the tree to the check-status branch is safe.
function tryWrite(results, meta) {
  const dir = git(["rev-parse", "--show-toplevel"]);
  let fetched = true;
  try {
    git(["fetch", "--quiet", "--depth=1", "origin", `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`], { cwd: dir });
  } catch {
    fetched = false; // first run: the branch does not exist yet
  }
  if (fetched) {
    git(["checkout", "--quiet", "--force", "-B", `${BRANCH}-local`, `origin/${BRANCH}`], { cwd: dir });
  } else {
    git(["checkout", "--quiet", "--force", "--orphan", `${BRANCH}-local-${Date.now()}`], { cwd: dir });
    git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "."], { cwd: dir });
  }
  git(["clean", "-fdxq"], { cwd: dir });
  const path = join(dir, FILE);
  let existing = null;
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      existing = null; // unreadable: start fresh rather than wedge every run
    }
  }
  const doc = mergeChecks(existing, results, meta);
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
  writeFileSync(join(dir, "README.md"), README);
  git(["add", FILE, "README.md"], { cwd: dir });
  const summary = results.map((r) => `${r.check} ${r.result}`).join(", ");
  git(
    ["-c", "user.name=github-actions[bot]", "-c", "user.email=github-actions[bot]@users.noreply.github.com",
      "commit", "--quiet", "--allow-empty", "-m", `check-status: ${summary}`],
    { cwd: dir },
  );
  git(["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], { cwd: dir });
  return true;
}

async function recordMode() {
  // record mode switches the working tree to another branch and cleans it.
  // That is fine in a throwaway Actions checkout and destructive anywhere
  // else, so it refuses to run outside Actions unless a test says so.
  if (process.env.GITHUB_ACTIONS !== "true" && process.env.RECORD_CHECK_ALLOW_LOCAL !== "1") {
    console.log("record-check: record mode only runs inside GitHub Actions (it rewrites the working tree). Nothing done.");
    return;
  }
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS || "{}");
  } catch (err) {
    console.log(`::warning::record-check: NEEDS is not JSON (${err.message}); nothing recorded.`);
    return;
  }
  const results = resultsFromNeeds(needs);
  if (results.length === 0) {
    console.log("record-check: no check reported in this run (all skipped). Nothing to record.");
    return;
  }
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const repo = process.env.GITHUB_REPOSITORY || "";
  const meta = {
    repo,
    now: (process.env.RECORD_NOW ? new Date(process.env.RECORD_NOW) : new Date()).toISOString(),
    event: process.env.GITHUB_EVENT_NAME || "manual",
    workflow: process.env.GITHUB_WORKFLOW || "",
    sha: process.env.GITHUB_SHA || "",
    runUrl: repo && process.env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : "",
  };
  for (const r of results) console.log(`record-check: ${r.check} = ${r.result}${r.reason ? " (" + r.reason + ")" : ""}`);
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      tryWrite(results, meta);
      console.log(`record-check: wrote ${FILE} on ${BRANCH} (attempt ${attempt}).`);
      return;
    } catch (err) {
      const msg = (err.stderr || err.message || "").toString().trim().split("\n").slice(-2).join(" ");
      console.log(`record-check: attempt ${attempt} did not land (${msg}); retrying on the newest ${BRANCH}.`);
      await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
  console.log(`::warning::record-check: could not write ${FILE} after 6 attempts. The brief will see these checks as stale.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "run") {
    runMode(rest).catch((err) => {
      console.error("record-check run: " + err.message);
      process.exit(2);
    });
  } else if (mode === "record") {
    recordMode().catch((err) => {
      console.log(`::warning::record-check record errored: ${err.message}`);
      process.exit(0);
    });
  } else {
    console.error("usage: record-check.mjs run --check NAME --every HOURS -- CMD ... | record-check.mjs record");
    process.exit(2);
  }
}
