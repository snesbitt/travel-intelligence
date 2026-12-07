// tests/netlify-ignore.test.mjs
//
// Added 2026-12-07. Runs the real scripts/netlify-ignore.sh against a
// throwaway git repo and checks its exit codes. Netlify's contract is
// inverted: exit 0 skips the deploy, any other exit builds it.
//
// The case that matters most: with no build cache, Netlify sets
// CACHED_COMMIT_REF to the commit being built. The diff is then empty, and a
// script without a guard skips every deploy from then on. Fitness Log stayed
// on a 2026-11-14 build until 2026-12-07 because of it.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(path.join(tmpdir(), 'ti-netlify-ignore-'));
const git = (...a) => execFileSync('git', a, { cwd: work, stdio: 'pipe' }).toString().trim();
let failed = 0;

function run(cached, head) {
  return spawnSync('bash', ['scripts/netlify-ignore.sh'], {
    cwd: work,
    env: { ...process.env, CACHED_COMMIT_REF: cached, COMMIT_REF: head },
    encoding: 'utf-8',
  }).status;
}
function check(label, actual, expected) {
  if (actual === expected) console.log('  ok   ' + label);
  else { failed += 1; console.error(`  FAIL ${label} (expected exit ${expected}, got ${actual})`); }
}
function commitAfter(file, body) {
  writeFileSync(path.join(work, file), body);
  git('add', '-A');
  git('commit', '-qm', file);
  return git('rev-parse', 'HEAD');
}

try {
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  mkdirSync(path.join(work, 'scripts'));
  copyFileSync(path.join(repoRoot, 'scripts', 'netlify-ignore.sh'), path.join(work, 'scripts', 'netlify-ignore.sh'));
  writeFileSync(path.join(work, 'index.html'), '<!doctype html>\n');
  writeFileSync(path.join(work, 'README.md'), 'readme\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');

  check('no cached commit ref builds', run('', base), 1);
  check('cached ref equal to this commit builds', run(base, base), 1);
  const page = commitAfter('index.html', '<!doctype html><p>\n');
  check('a page change builds', run(base, page), 1);
  const docs = commitAfter('README.md', 'readme 2\n');
  check('a docs-only change skips', run(page, docs), 0);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failed) { console.error(`netlify-ignore: ${failed} failed`); process.exit(1); }
console.log('netlify-ignore checks passed.');
