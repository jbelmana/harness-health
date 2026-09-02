'use strict';
// Shared throwaway world for the SessionStart-hook suites, extracted when
// tests/harness-health-hook.test.js crossed the file-size line. It is the HARNESS, not a test:
// a fake `git` that RECORDS ITS ARGV, a fake sentinel.sh and a fake weekly script that each record
// their invocation, and the env seams the hook exposes for exactly this.
//
// Every branch worth testing in that hook is one a healthy box never takes: an unparseable
// heartbeat, a corrupt debounce stamp, a git that fails mid-mirror, an interpreter that cannot be
// spawned. Those are the paths that get reasoned about rather than run — and the two defects the
// hook shipped with (a case-mismatched pathspec, and `git` resolving to an attribution shim) were
// both found by EXECUTING it, not by reading it.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');

const HOOK = path.join(__dirname, '..', '..', 'hooks', 'harness-health-check.js');
const STDIN = fs.readFileSync(path.join(__dirname, '..', '..', 'fixtures', 'hook-stdin.json'));
const q = JSON.stringify;   // shell-quote a tmpdir path inside the generated fixtures

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-hook-'));
  const hh = path.join(root, 'hh'); const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(hh, 'state', 'pending-mirror'), { recursive: true });
  fs.mkdirSync(path.join(hh, 'bin'), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const ran = path.join(root, 'sentinel-ran');
  const sentinel = path.join(hh, 'bin', 'sentinel.sh');
  fs.writeFileSync(sentinel, `#!/bin/bash\nprintf '%s\\n' "$*" > ${q(ran)}\n`);
  fs.chmodSync(sentinel, 0o755);
  // The weekly closeout-truth leg, faked the same way and recorded separately -- the whole point of
  // the tests below is that the two legs fire on INDEPENDENT stamps.
  const coRan = path.join(root, 'closeout-ran');
  const weekly = path.join(hh, 'bin', 'closeout-truth-weekly.sh');
  fs.writeFileSync(weekly, `#!/bin/bash\nprintf '%s\\n' "ran" > ${q(coRan)}\n`);
  fs.chmodSync(weekly, 0o755);
  // Fake git: appends its argv to a log, fails ONCE while the marker exists (an index.lock, a
  // rebase in progress — the class of failure that must not cost a report), and answers `diff`
  // with a staged path unless HH_TEST_CLEAN says the index is already clean.
  const gitLog = path.join(root, 'git.log'); const failMark = path.join(root, 'git-fail');
  const git = path.join(root, 'git');
  fs.writeFileSync(git, [
    '#!/bin/bash',
    `printf '%s\\n' "$*" >> ${q(gitLog)}`,
    `if [ -f ${q(failMark)} ]; then rm -f ${q(failMark)}; echo "fatal: simulated index.lock" >&2; exit 128; fi`,
    // HH_TEST_RACE names a pending report to REPLACE, from inside the `git add` call — i.e. exactly
    // where a real sentinel run's renameSync lands: after the hook copied the old bytes, before it
    // unlinks the name. rm-then-write, not truncate-and-write, because rename gives the replacement
    // a NEW INODE and that is what the hook discriminates on.
    'if [ "$3" = "add" ] && [ -n "${HH_TEST_RACE:-}" ]; then rm -f "$HH_TEST_RACE"; printf "# replaced mid-flight\\n" > "$HH_TEST_RACE"; fi',
    'if [ "$3" = "diff" ] && [ -z "${HH_TEST_CLEAN:-}" ]; then printf "docs/harness-health/staged.md\\n"; fi',
    'exit 0',
  ].join('\n'));
  fs.chmodSync(git, 0o755);
  return {
    root, hh, ws, ran, coRan, git, gitLog, failMark,
    pending: path.join(hh, 'state', 'pending-mirror'),
    hb: path.join(hh, 'state', 'heartbeat.json'),
    stamp: path.join(hh, 'state', 'last-session-run'),
    coStamp: path.join(hh, 'state', 'last-closeout-run'),
    dst: path.join(ws, 'docs', 'harness-health'),
  };
}

function runHook(w, env = {}) {
  return spawnSync(process.execPath, [HOOK], {
    encoding: 'utf8', input: STDIN,
    env: { ...process.env, HH_HOOK_ROOT: w.hh, HH_MIRROR_ROOT: w.ws, HH_GIT: w.git, ...env },
  });
}

const beat = (w, ts) => fs.writeFileSync(w.hb, JSON.stringify({ ts, leg: 'session' }));
const freshStamp = w => fs.writeFileSync(w.stamp, String(Date.now()));
const freshCoStamp = w => fs.writeFileSync(w.coStamp, String(Date.now()));
const gitLines = w => (fs.existsSync(w.gitLog) ? fs.readFileSync(w.gitLog, 'utf8') : '');
const report = (w, name) => fs.writeFileSync(path.join(w.pending, name), `# ${name}\n`);
async function appears(p, ms = 4000) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    if (fs.existsSync(p)) return true;
    await new Promise(r => setTimeout(r, 25));
  }
  return false;
}

module.exports = { world, runHook, beat, freshStamp, freshCoStamp, gitLines, report, appears, HOOK, STDIN };
