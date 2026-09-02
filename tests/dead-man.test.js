'use strict';
// Spec §Success criteria 4: "A deliberately skipped run produces a dead-man alert next session
// (test it)." This is that test, and it drives the INSTALLED hook — `~/.claude/hooks/
// harness-health-check.js`, the copy the harness actually executes at SessionStart — not the repo
// copy. The two are a declared mirror pair (config.mirrorPairs), so `two-homes` polices the
// sameness; what THIS file proves is that the artifact wired into settings.json fires the alarm.
//
// SAFETY — every seam points at a throwaway root, and that is not politeness, it is the test:
//   HH_HOOK_ROOT   → a tmpdir whose state/heartbeat.json we backdate. The operator's real heartbeat
//                    is never touched, so there is nothing to "restore" and no window in which a
//                    crashed test leaves the live sentinel appearing dead.
//   HH_MIRROR_ROOT → a tmpdir with no git repo. The mirror stage finds nothing pending and nothing
//                    at the destination and returns before its first git call, so this test cannot
//                    commit to the real workspace repo.
//   HH_HOOK_SHELL  → /usr/bin/true, so the spawn stage cannot start a real sentinel sweep.
// HARNESS_HEALTH_SMOKE is deliberately UNSET: the smoke guard is the first statement in the hook and
// would return before the dead-man stage ever ran, turning this into a test of nothing.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const INSTALLED = path.join(os.homedir(), '.claude', 'hooks', 'harness-health-check.js');
const DEAD_MAN_H = 48;

function runHook(ageHours) {
  const hookRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-deadman-'));
  const mirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-mirror-'));
  try {
    fs.mkdirSync(path.join(hookRoot, 'state'), { recursive: true });
    const ts = new Date(Date.now() - ageHours * 3.6e6).toISOString();
    fs.writeFileSync(path.join(hookRoot, 'state', 'heartbeat.json'),
      JSON.stringify({ ts, leg: 'session', red: 0, yellow: 0, inspected: 1, ms: 1 }) + '\n');
    const r = spawnSync(process.execPath, [INSTALLED], {
      encoding: 'utf8',
      env: { ...process.env, HH_HOOK_ROOT: hookRoot, HH_MIRROR_ROOT: mirrorRoot, HH_HOOK_SHELL: '/usr/bin/true', HARNESS_HEALTH_SMOKE: '' },
    });
    return { ...r, hookRoot, mirrorRoot };
  } finally {
    fs.rmSync(hookRoot, { recursive: true, force: true });
    fs.rmSync(mirrorRoot, { recursive: true, force: true });
  }
}

test('the installed hook exists — the alarm cannot fire from a file that is not wired', () => {
  assert.ok(fs.existsSync(INSTALLED), `${INSTALLED} missing — SessionStart has nothing to run`);
});

test('a heartbeat backdated 3 days raises DEAD-MAN on stderr', () => {
  const r = runHook(72);
  assert.strictEqual(r.status, 0, `hook contract is always exit 0, got ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /HARNESS-HEALTH DEAD-MAN/);
  // The measured age must be reported, not just the word: an alarm that says "may be dead" without
  // saying how long is one the operator has to go investigate before they can even triage it.
  assert.match(r.stderr, /last heartbeat 7[0-9]h ago/);
  // stdout is injected into the session's context. This hook has nothing to say to the model, and a
  // dead-man line arriving as model context instead of operator output is a different bug.
  assert.strictEqual(r.stdout, '');
});

test('a fresh heartbeat stays silent — the assertion above discriminates', () => {
  const r = runHook(1);
  assert.strictEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /DEAD-MAN/);
});

test('the threshold is 48h, and both sides of it are exercised', () => {
  assert.doesNotMatch(runHook(DEAD_MAN_H - 2).stderr, /DEAD-MAN/);
  assert.match(runHook(DEAD_MAN_H + 2).stderr, /HARNESS-HEALTH DEAD-MAN/);
});

test('an unreadable ts reads as dead, never as healthy', () => {
  // Date.parse(undefined) is NaN and `NaN > 48` is false, so a truncated heartbeat would otherwise
  // report as a healthy one forever. Unreadable liveness is not liveness.
  const hookRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-deadman-'));
  const mirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-mirror-'));
  try {
    fs.mkdirSync(path.join(hookRoot, 'state'), { recursive: true });
    fs.writeFileSync(path.join(hookRoot, 'state', 'heartbeat.json'), '{"leg":"session"}\n');
    const r = spawnSync(process.execPath, [INSTALLED], {
      encoding: 'utf8',
      env: { ...process.env, HH_HOOK_ROOT: hookRoot, HH_MIRROR_ROOT: mirrorRoot, HH_HOOK_SHELL: '/usr/bin/true', HARNESS_HEALTH_SMOKE: '' },
    });
    assert.strictEqual(r.status, 0);
    assert.match(r.stderr, /DEAD-MAN: heartbeat has no readable ts/);
  } finally {
    fs.rmSync(hookRoot, { recursive: true, force: true });
    fs.rmSync(mirrorRoot, { recursive: true, force: true });
  }
});

test('no heartbeat file at all reports "never run", not silence', () => {
  const hookRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-deadman-'));
  const mirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-mirror-'));
  try {
    const r = spawnSync(process.execPath, [INSTALLED], {
      encoding: 'utf8',
      env: { ...process.env, HH_HOOK_ROOT: hookRoot, HH_MIRROR_ROOT: mirrorRoot, HH_HOOK_SHELL: '/usr/bin/true', HARNESS_HEALTH_SMOKE: '' },
    });
    assert.strictEqual(r.status, 0);
    assert.match(r.stderr, /DEAD-MAN: no heartbeat file — sentinel has never run/);
  } finally {
    fs.rmSync(hookRoot, { recursive: true, force: true });
    fs.rmSync(mirrorRoot, { recursive: true, force: true });
  }
});
