'use strict';
// Throwaway git fixtures shared by the repos suites. Not a *.test.js file, so `node --test
// tests/*.test.js` never runs it as a suite. Every repo built here lives in os.tmpdir(); no test
// in this repo may probe a real project.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');

// GIT_CONFIG_GLOBAL/SYSTEM are neutered so the operator's own git config (hooks, templates,
// signing) cannot make these fixtures behave differently on another machine.
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
}
function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `hh-${tag}-`)); }
function real(p) { return fs.realpathSync(p); } // macOS: /var is a symlink into /private/var

// Lone repo: committed, no remote at all.
function soloRepo() {
  const dir = tmp('solo');
  git(dir, 'init', '-b', 'main', '.');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, 'add', '.'); git(dir, 'commit', '-m', 'x');
  return dir;
}

// Cloned repo with a real upstream, so `rev-list @{u}..` has something to resolve.
function trackedRepo() {
  const box = tmp('tracked');
  const bare = path.join(box, 'origin.git');
  git(box, 'init', '--bare', '-b', 'main', bare);
  const work = path.join(box, 'work');
  git(box, 'clone', bare, work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'a');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'x');
  git(work, 'push', '-u', 'origin', 'main');
  return work;
}

// Detached HEAD. `@{u}` genuinely cannot resolve here, and git says so in its own words —
// measured, git 2.x: `fatal: HEAD does not point to a branch`. A REAL fixture rather than a
// synthetic stderr string, because the value of NO_UPSTREAM is that it matches what git actually
// prints; a hand-written string only proves the regex matches itself.
function detachedRepo() {
  const dir = soloRepo();
  git(dir, 'checkout', '--detach', 'HEAD');
  return dir;
}

// Unborn branch: initialised, never committed. Measured stderr: `fatal: no such branch: 'main'`.
// This is the case that must NOT be conflated with "no upstream configured" as a defect class —
// an empty repo is not an un-backed-up one — but git answers 128 for both, so the wording is the
// only discriminator and it is worth a real fixture.
function unbornRepo() {
  const dir = tmp('unborn');
  git(dir, 'init', '-b', 'main', '.');
  return dir;
}

function commits(repo, n) {
  for (let i = 0; i < n; i++) git(repo, 'commit', '--allow-empty', '-m', `c${i}`);
}
function stale(findings) { return findings.filter(f => /stale checkouts/.test(f.symptom)); }

module.exports = { ENV, git, tmp, real, soloRepo, trackedRepo, detachedRepo, unbornRepo, commits, stale };
