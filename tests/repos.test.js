const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const check = require('../checks/repos.js');
const { git, tmp, soloRepo, trackedRepo, detachedRepo, unbornRepo, commits } = require('./helpers/git-repos.js');
const { fid } = require('../lib/registry.js');

// Per-repo probe semantics: dirty, upstream, structural reds, priority, inspected accounting.
// The worktree registry lives in repos-worktrees.test.js.

test('dirty tree is a yellow with its count; no upstream is red when one is expected', () => {
  const repo = soloRepo();
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed');
  const res = check({ repos: [{ path: repo, priority: 1, expectUpstream: true }] });
  assert.ok(res.inspected >= 3, `inspected=${res.inspected}`);
  const dirty = res.findings.find(f => /uncommitted/.test(f.symptom));
  assert.equal(dirty.severity, 'yellow');
  // The count is a NON-HASHED field, never hashed text: lib/registry.js keys identity on
  // `path|symptom`, so a count in the symptom mints a new id on every edit and re-fires the
  // notifier for one unfixed defect (harness-git.js and runtime.js took the same fix).
  assert.equal(dirty.count, 2);
  assert.ok(!/\b2\b/.test(dirty.symptom), `count leaked into the hashed text: ${dirty.symptom}`);
  const up = res.findings.find(f => /upstream/.test(f.symptom));
  assert.equal(up.severity, 'red');
});

test('an unfixed repo keeps ONE registry id as its counts move', () => {
  const repo = trackedRepo(); commits(repo, 3);
  const pick = k => check({ repos: [{ path: repo }] }).findings.find(f => k.test(f.symptom));
  const ahead3 = pick(/unpushed/);
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
  const dirty1 = pick(/uncommitted/);
  commits(repo, 4); fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
  const ahead7 = pick(/unpushed/); const dirty2 = pick(/uncommitted/);
  assert.equal(ahead3.ahead, 3); assert.equal(ahead7.ahead, 7);
  assert.equal(dirty1.count, 1); assert.equal(dirty2.count, 2);
  assert.equal(ahead7.severity, 'red'); // severity may escalate — it is not part of identity
  assert.equal(fid(ahead7), fid(ahead3), 'the unpushed id moved with the count');
  assert.equal(fid(dirty2), fid(dirty1), 'the dirty id moved with the count');
});

test('expectUpstream:false silences the upstream red; omitting it does NOT', () => {
  const repo = soloRepo();
  const opted = check({ repos: [{ path: repo, expectUpstream: false }] });
  assert.deepEqual(opted.findings.filter(f => /upstream/.test(f.symptom)), []);
  assert.ok(opted.inspected >= 3); // the probe still ran — silenced, not skipped
  const defaulted = check({ repos: [{ path: repo }] });
  assert.equal(defaulted.findings.find(f => /upstream/.test(f.symptom)).severity, 'red');
});

test('a FAILED @{u} probe is yellow — never the structural "no upstream" red', () => {
  const repo = trackedRepo();                       // this repo definitely HAS an upstream
  const shimDir = tmp('shim');
  // Must be a REAL git binary, never whatever PATH resolves first: this machine's first `git` is a
  // terminal-attribution wrapper that re-resolves `git` through PATH, so with the shim prepended it
  // calls the shim, which calls the wrapper, until the 10s timeout fires (measured).
  const realGit = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'].find(p => fs.existsSync(p))
    || execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  // Shim ONLY the @{u} call, so every other probe still runs for real — the module must not be able
  // to pass this by skipping work. `expectUpstream` is deliberately left unset: setting it false
  // would opt out of the exact branch under test.
  fs.writeFileSync(path.join(shimDir, 'git'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = '@{u}' ] && { echo "fatal: unable to read index" >&2; exit 128; }; done\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${shimDir}:${saved}`;
  try {
    const res = check({ repos: [{ path: repo }] });
    const failed = res.findings.find(f => /upstream probe failed/.test(f.symptom));
    assert.ok(failed, JSON.stringify(res.findings));
    assert.equal(failed.severity, 'yellow');
    assert.match(failed.symptom, /unable to read index/);
    assert.deepEqual(res.findings.filter(f => f.severity === 'red'), []);
    assert.ok(!res.findings.some(f => /no upstream configured/.test(f.symptom)));
  } finally { process.env.PATH = saved; }
});

// REAL GIT, not a hand-written stderr string. The whole value of NO_UPSTREAM is that it matches
// what git ACTUALLY prints; a synthetic-only table proves the regex matches itself and would sail
// through a git release that reworded the message — the silent-green class this repo exists to
// catch. Two of the four wordings are reproducible as fixtures, so they are.
test('detached HEAD is a real "no upstream" answer — red, never a probe failure', () => {
  const res = check({ repos: [{ path: detachedRepo() }] });
  const up = res.findings.find(f => /no upstream configured/.test(f.symptom));
  assert.ok(up, JSON.stringify(res.findings, null, 1));
  assert.equal(up.severity, 'red');
  assert.ok(!res.findings.some(f => /upstream probe failed/.test(f.symptom)));
  // and the opt-out still silences it on a real repo, not just a synthetic error
  assert.deepEqual(check({ repos: [{ path: detachedRepo(), expectUpstream: false }] })
    .findings.filter(f => /upstream/.test(f.symptom)), []);
});

test('an unborn branch answers "no such branch" — still red, never a crash', () => {
  const repo = unbornRepo();
  const res = check({ repos: [{ path: repo }] });
  const up = res.findings.find(f => /no upstream configured/.test(f.symptom));
  assert.ok(up, JSON.stringify(res.findings, null, 1));
  assert.equal(up.severity, 'red');
  assert.ok(!res.findings.some(f => /probe failed|not a git repo/.test(f.symptom)),
    'an empty repo is not a broken one');
  assert.equal(res.inspected, 3); // all three probes ran against a repo with no commits at all
});

test('git genuinely answering "no upstream" is still red in all four of its wordings', () => {
  const answered = check.answeredNoUpstream;
  // The two wordings above are covered by real fixtures; these are the two that need a remote
  // configuration this suite will not build (an @{u} pointing at a deleted remote branch) plus the
  // canonical no-upstream line, kept as a unit table over the exported predicate.
  for (const line of [
    "fatal: no upstream configured for branch 'main'",
    'fatal: HEAD does not point to a branch',
    "fatal: no such branch: 'main'",
    "fatal: ambiguous argument '@{u}': unknown revision or path not in the working tree.",
  ]) assert.equal(answered({ status: 128, stderr: line }), true, line);
  // a failure that is NOT an answer must never be read as one
  assert.equal(answered({ status: 128, stderr: 'fatal: unable to read index' }), false);
  assert.equal(answered({ code: 'ETIMEDOUT', killed: true, stderr: '' }), false);
});

test('unpushed commits are yellow, and red past the harness-git threshold of 5', () => {
  const few = trackedRepo(); commits(few, 3);
  const f1 = check({ repos: [{ path: few }] }).findings.find(f => /unpushed/.test(f.symptom));
  assert.equal(f1.severity, 'yellow');
  assert.equal(f1.ahead, 3);
  const many = trackedRepo(); commits(many, 6);
  assert.equal(check({ repos: [{ path: many }] }).findings.find(f => /unpushed/.test(f.symptom)).severity, 'red');
  const clean = trackedRepo();
  assert.deepEqual(check({ repos: [{ path: clean }] }).findings, []);
});

test('a missing path and a non-git path are two distinct reds', () => {
  const gone = path.join(tmp('gone'), 'nope');
  const missing = check({ repos: [{ path: gone }] });
  assert.equal(missing.findings.length, 1);
  assert.equal(missing.findings[0].severity, 'red');
  assert.match(missing.findings[0].symptom, /missing|not on disk/i);
  const plain = tmp('plain');
  const notGit = check({ repos: [{ path: plain }] });
  assert.equal(notGit.findings.length, 1);
  assert.equal(notGit.findings[0].severity, 'red');
  assert.match(notGit.findings[0].symptom, /not a git repo/i);
  assert.notEqual(missing.findings[0].symptom, notGit.findings[0].symptom);
  assert.ok(missing.inspected >= 1 && notGit.inspected >= 1); // never a vacuous pass
});

test('a row pointing INSIDE a repo is red, not a silent report of the ancestor', () => {
  const repo = soloRepo();
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x'); // ancestor state the probes would borrow
  const res = check({ repos: [{ path: path.join(repo, 'sub') }] });
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].severity, 'red');
  assert.match(res.findings[0].symptom, /not a repo root/);
  assert.ok(!res.findings.some(f => /uncommitted/.test(f.symptom))); // never the ancestor's numbers
  // a real root still passes the same guard (realpath: /var vs /private/var on macOS)
  assert.deepEqual(check({ repos: [{ path: repo, expectUpstream: false }] }).findings.map(f => f.symptom),
    ['uncommitted paths — work not captured in any commit']);
});

test('priority rides along on findings and orders them, but never changes severity', () => {
  const low = soloRepo(); fs.writeFileSync(path.join(low, 'x.txt'), 'x');
  const high = soloRepo(); fs.writeFileSync(path.join(high, 'x.txt'), 'x');
  const res = check({
    repos: [{ path: low, priority: 9, expectUpstream: false }, { path: high, priority: 1, expectUpstream: false }],
  });
  assert.equal(res.findings[0].path.startsWith(high), true, JSON.stringify(res.findings));
  assert.equal(res.findings[0].priority, 1);
  assert.equal(res.findings.find(f => f.path.startsWith(low)).severity, 'yellow'); // same class, same severity
});

test('inspected is repos x probes and no config means no inspection (contract FAILs it upstream)', () => {
  const a = trackedRepo(); const b = trackedRepo();
  const one = check({ repos: [{ path: a }] });
  const two = check({ repos: [{ path: a }, { path: b }] });
  assert.equal(two.inspected, one.inspected * 2);
  assert.equal(check({ repos: [] }).inspected, 0);
  assert.equal(check({}).inspected, 0);
});

test('a failed probe is yellow, not red — a transient lock must not FAIL the whole check', () => {
  if (process.getuid && process.getuid() === 0) return; // root bypasses the permission bit
  const repo = soloRepo();
  const index = path.join(repo, '.git/index');
  fs.chmodSync(index, 0);              // status fails; rev-parse --show-toplevel still succeeds
  try {
    const res = check({ repos: [{ path: repo, expectUpstream: false }] });
    const failed = res.findings.find(f => /dirty-tree probe failed/.test(f.symptom));
    assert.equal(failed.severity, 'yellow');
    assert.match(failed.symptom, /Permission denied/);
    assert.deepEqual(res.findings.filter(f => f.severity === 'red'), []);
  } finally { fs.chmodSync(index, 0o644); }
});

test('a timed-out probe is named as a timeout, never as "not a git repo"', () => {
  assert.equal(check.timedOut({ code: 'ETIMEDOUT' }), true);
  assert.equal(check.timedOut({ killed: true, signal: 'SIGKILL', status: null }), true); // SIGKILL escalation
  assert.equal(check.timedOut({ status: 128, message: 'fatal: not a git repository' }), false);
  assert.equal(check.timedOut(null), false);
});

test('a repo path with a space survives the probes (argv array, never a shell string)', () => {
  const box = tmp('space');
  const repo = path.join(box, 'my repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main', '.');
  git(repo, 'commit', '--allow-empty', '-m', 'x');
  const res = check({ repos: [{ path: repo, expectUpstream: false }] });
  assert.deepEqual(res.findings, []);
  assert.ok(res.inspected >= 3);
});
