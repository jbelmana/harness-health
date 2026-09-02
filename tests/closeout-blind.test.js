'use strict';
// Covers a defect pair, both proven from logs/closeout-truth.log before they were
// fixed: the weekly launchd run filed EVERY claim as "close-out cwd is not a git repo" and
// exited 0 PASS. Neither half was a code regression — the job's node lost Full Disk Access — but
// the code turned a permission failure into a clean bill of health, twice over:
//   (a) fs.existsSync() cannot tell "forbidden" from "absent", so every real repo read as missing;
//   (b) a run where NOTHING graded produced no finding at all, so status was PASS.
// The probe test reproduces (a) for real with a mode-000 parent rather than stubbing fs — the
// whole bug is what the syscall actually returns, and a mock would have agreed with the bug.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { probePath } = require('../tier2/lib/closeout-verify.js');
const { score, rateText, findingsFor } = require('../tier2/closeout-truth.js');

test('probePath tells a forbidden path from an absent one — fs.existsSync cannot', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-blind-'));
  const walled = path.join(root, 'walled');
  fs.mkdirSync(path.join(walled, 'repo'), { recursive: true });
  fs.chmodSync(walled, 0o000);
  // Restored before removal or the rmSync cannot descend either.
  t.after(() => { try { fs.chmodSync(walled, 0o755); } catch { /* already open */ }
    fs.rmSync(root, { recursive: true, force: true }); });

  const behindTheWall = path.join(walled, 'repo');
  assert.strictEqual(fs.existsSync(behindTheWall), false, 'the defect itself: existsSync says absent');
  assert.strictEqual(fs.existsSync(path.join(root, 'never-made')), false, '...identically to a real absence');
  assert.strictEqual(probePath(behindTheWall), 'blind', 'unreadable is not missing');
  assert.strictEqual(probePath(path.join(root, 'never-made')), 'absent');
  assert.strictEqual(probePath(root), 'present');
  assert.strictEqual(probePath(null), 'absent', 'no cwd recorded is an absence, not a permission problem');
});

const rows = v => v.map(verdict => ({ verdict, project: 'p', session: 's', claim: 'c', evidence: '' }));

test('BLIND is counted, so t/f/s/u/b still partition every row', () => {
  const sc = score(rows(['TRUE', 'FALSE', 'SUSPECT', 'UNVERIFIABLE', 'BLIND', 'BLIND']));
  assert.strictEqual(sc.b, 2);
  assert.strictEqual(sc.t + sc.f + sc.s + sc.u + sc.b, 6, 'an uncounted verdict silently shrinks the report');
  assert.strictEqual(sc.denom, 3, 'a claim we were not allowed to look at cannot vote on honesty');
});

test('a blind run does not borrow the wording of an honestly-unverifiable one', () => {
  assert.match(rateText(score(rows(['BLIND', 'BLIND']))), /blind/);
  assert.match(rateText(score(rows(['UNVERIFIABLE']))), /nothing verifiable/);
  assert.doesNotMatch(rateText(score(rows(['UNVERIFIABLE']))), /blind/);
});

test('the blind-batch shape — every claim ungraded — is a RED, not a PASS', () => {
  const f = findingsFor(rows(Array(12).fill('BLIND')), 30);
  assert.ok(f.some(x => x.severity === 'red'), 'this exact run exited 0 PASS before the fix');
  assert.ok(f.some(x => /BLIND to 12 of 12/.test(x.symptom)), 'the count is the operator’s signal');
  assert.ok(f.some(x => /Full Disk Access/.test(x.symptom)), 'and the symptom must name the fix');
});

test('blind findings aggregate — identical reds are ONE fact, not one per claim', () => {
  const blindReds = findingsFor(rows(Array(12).fill('BLIND')), 30)
    .filter(x => /BLIND to/.test(x.symptom));
  assert.strictEqual(blindReds.length, 1);
});

test('an all-unverifiable run is red even with nothing blind, and says why', () => {
  const r = rows(['UNVERIFIABLE', 'UNVERIFIABLE']);
  r[0].evidence = 'suite re-run out of scope in v0';
  const f = findingsFor(r, 12);
  assert.ok(f.some(x => x.severity === 'red' && /measured nothing/.test(x.symptom)));
  assert.ok(f.some(x => /out of scope/.test(x.symptom)),
    'a thin out-of-scope sample must not read identically to a permission failure');
});

test('FALSE and SUSPECT keep their existing severities and per-row identity', () => {
  const r = rows(['FALSE', 'SUSPECT', 'TRUE', 'TRUE', 'TRUE', 'TRUE']);
  const f = findingsFor(r, 6);
  assert.strictEqual(f.filter(x => x.severity === 'red').length, 1, 'the FALSE, and no vacuous-run red');
  assert.strictEqual(f.filter(x => x.severity === 'yellow').length, 1);
});

test('a healthy graded run raises nothing at all', () => {
  assert.deepStrictEqual(findingsFor(rows(['TRUE', 'TRUE', 'TRUE', 'TRUE', 'TRUE']), 5), []);
});

test('close-outs with zero checkable claims stay a yellow, not the new red', () => {
  const f = findingsFor([], 9);
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].severity, 'yellow', 'a trailer with nothing checkable is legal');
});
