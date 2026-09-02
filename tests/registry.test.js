const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { diff, fid, load, normalizeSymptom } = require('../lib/registry.js');
const { runCheck } = require('../lib/contract.js');
const f = { severity: 'red', path: 'a.js', symptom: 'broken' };
const reg = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hh-')), 'r.jsonl');

test('same findings twice never re-appear (idempotency)', () => {
  const file = reg();
  assert.equal(diff(file, [f], 't1').appeared.length, 1);
  assert.equal(diff(file, [f], 't2').appeared.length, 0);
});
test('disappearance resolves; reappearance re-opens', () => {
  const file = reg();
  diff(file, [f], 't1');
  assert.equal(diff(file, [], 't2').resolved.length, 1);
  assert.equal(diff(file, [f], 't3').appeared.length, 1);
});

// --- hardening round: what identity is made of, and what it is deliberately blind to ---

test('fid keys on path|symptom ONLY — non-hashed extras never move an id', () => {
  const base = fid({ path: 'p', symptom: 's' });
  // every count-carrying field the checks emit (harness-git ahead/dirtyCount/ghostCount, repos
  // count/registered/disk, runtime pinCount, repos priority) must be invisible to identity
  assert.equal(fid({ path: 'p', symptom: 's', ahead: 3, count: 9, priority: 1, severity: 'red' }), base);
  assert.equal(fid({ path: 'p', symptom: 's', ahead: 40 }), base);
  assert.notEqual(fid({ path: 'p', symptom: 'other' }), base);
  assert.notEqual(fid({ path: 'other', symptom: 's' }), base);
  assert.equal(base.length, 16);
});

test('a crash symptom keys on the error class, not the volatile message tail', () => {
  // contract.js writes `check crashed: <Class>: <message>`, and the message carries a tmpdir path
  // that is different on every single run. Hashing it re-announced the same crashing check forever.
  const a = runCheck('repos', () => { throw new Error("ENOENT: open '/var/folders/T/hh-aaa/x'"); }).findings[0];
  const b = runCheck('repos', () => { throw new Error("ENOENT: open '/var/folders/T/hh-bbb/x'"); }).findings[0];
  assert.notEqual(a.symptom, b.symptom, 'fixture defect: the two messages must actually differ');
  assert.equal(fid(a), fid(b), 'a volatile message tail moved the crash id');
  // the class still separates genuinely different failures in the same check
  const t = runCheck('repos', () => { throw new TypeError('x is not a function'); }).findings[0];
  assert.notEqual(fid(t), fid(a));
  // and the same class in a DIFFERENT check is a different finding (path is the check name)
  assert.notEqual(fid(runCheck('hooks', () => { throw new TypeError('x'); }).findings[0]), fid(t));
  assert.equal(normalizeSymptom(a.symptom), 'check crashed: Error');
  assert.equal(normalizeSymptom('harness repo dirty (M) — drift'), 'harness repo dirty (M) — drift');
  assert.equal(normalizeSymptom(undefined), '');
});

test('a crashing check settles to ONE open row and stays quiet across runs', () => {
  const file = reg();
  const crash = n => runCheck('repos', () => { throw new Error(`ENOENT: open '/tmp/run-${n}'`); }).findings;
  assert.equal(diff(file, crash(1), 't1').appeared.length, 1);
  const second = diff(file, crash(2), 't2');
  assert.equal(second.appeared.length, 0, 'the crash re-announced itself as a new defect');
  assert.equal(second.resolved.length, 0, 'the crash wrote a false resolved line for its old wording');
});

test('load: later lines win, blanks are skipped, and diff writes both states', () => {
  const file = reg();
  diff(file, [f], 't1');
  const opened = load(file);
  assert.equal(opened.size, 1);
  const [row] = [...opened.values()];
  assert.equal(row.id, fid(f));
  assert.equal(row.state, 'open');
  assert.equal(row.ts, 't1');
  assert.equal(row.symptom, 'broken');       // full symptom is STORED even though the hash normalizes
  diff(file, [], 't2');
  const after = load(file);
  assert.equal(after.size, 1, 'later lines win — a resolved row replaces its open row, never adds');
  assert.equal(after.get(fid(f)).state, 'resolved');
  assert.equal(after.get(fid(f)).ts, 't2');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
});

test('resolved rows carry the ORIGINAL open ts, not the clearing one', () => {
  const file = reg();
  diff(file, [f], 'first-seen');
  const { resolved } = diff(file, [], 'cleared-at');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].state, 'open', 'resolved[] hands back the STORED row, verbatim');
  assert.equal(resolved[0].ts, 'first-seen', 'a caller labelling this "resolved at" would be wrong');
  assert.equal(resolved[0].symptom, 'broken'); // the detail the notifier needs survives
});
