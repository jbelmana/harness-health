const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const check = require('../checks/manifest.js');
const { promote } = require('../checks/manifest.js');
const { runCheck } = require('../lib/contract.js');

// WHOLESALE DELETION — the ballot-locked escalation, and the row-ordering fix that
// makes its evidence visible. Its own file rather than more of manifest.test.js, which is already
// the walk/baseline/promote/drift concern at 128 lines; this is the severity POLICY.
//
// Per-file drift is yellow because one changed or missing file is usually a human editing a human's
// file. More than half of a surface disappearing at once is a different EVENT, and reporting it in
// the same colour as a one-line edit is how an `rm -rf` on the wrong path reaches the operator as
// item 34 of a WARN.
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
function surface(root, key, n, body = 'x') {
  const d = path.join(root, key);
  fs.mkdirSync(d, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(d, `f${i}.sh`), body);
  return d;
}
const remove = (dir, n) => { for (let i = 0; i < n; i++) fs.unlinkSync(path.join(dir, `f${i}.sh`)); };
function baselined(root, globs) {
  const baselineFile = path.join(root, 'manifest.sha256');
  const cfg = { manifestRoot: root, manifestGlobs: globs, baselineFile };
  promote(check.globEntries(cfg).entries, baselineFile);
  return cfg;
}

test('more than half of a surface gone from disk is RED, and the check FAILs', () => {
  const root = tmp('hh-wd-');
  const d = surface(root, 'scripts', 8);
  const cfg = baselined(root, ['scripts']);
  assert.deepEqual(check(cfg).findings, [], 'a promoted surface must start clean');

  remove(d, 5);                                  // 5 of 8 — past the floor
  const r = check(cfg);
  const red = r.findings.find(f => f.severity === 'red');
  assert.ok(red, `no escalation: ${JSON.stringify(r.findings, null, 1)}`);
  assert.match(red.symptom, /^wholesale deletion/);
  assert.equal(red.path, path.join(root, 'scripts'), 'the finding must name the SURFACE, not a file');
  assert.equal(runCheck('manifest', () => check(cfg)).status, 'FAIL');

  // The counts ride as NON-HASHED extras. lib/registry.js keys identity on `path|symptom`, so a
  // count inside the symptom would mint a new id for every further file that went missing —
  // re-announcing one ongoing deletion as a stream of fresh defects (the runtime.js pinCount class).
  assert.equal(red.removed, 5);
  assert.equal(red.baseline, 8);
  assert.ok(!/\d/.test(red.symptom), `a number reached the hashed symptom: ${red.symptom}`);

  // …and the per-file yellows are untouched: this is an ADDED summary, never a re-colouring. A
  // severity flip alone would be invisible to the registry (severity is not part of identity), so
  // the operator would get a FAIL that the notifier never mentions.
  assert.equal(r.findings.filter(f => f.severity === 'yellow').length, 5);
});

test('exactly half, and a surface too small to judge, stay yellow-only', () => {
  const half = tmp('hh-wh-');
  const d = surface(half, 'scripts', 8);
  const cfgHalf = baselined(half, ['scripts']);
  remove(d, 4);                                  // 4 of 8 is not MORE than half
  assert.ok(!check(cfgHalf).findings.some(f => f.severity === 'red'), 'the floor is exclusive');

  // WHOLESALE_MIN: on a 3-file surface "more than half" is two ordinary deletions, and a red the
  // operator has to explain away is a red the operator mutes. A deliberate blind spot — the shipped
  // globs are `scripts` and `skills`, so nothing real lands under it.
  const tiny = tmp('hh-wt-');
  const t = surface(tiny, 'scripts', 3);
  const cfgTiny = baselined(tiny, ['scripts']);
  remove(t, 3);
  const r = check(cfgTiny);
  assert.equal(r.findings.length, 3, JSON.stringify(r.findings));
  assert.ok(r.findings.every(f => f.severity === 'yellow'));
});

test('the census is PER SURFACE, and multi-segment globs are their own namespaces', () => {
  const root = tmp('hh-wp-');
  surface(root, 'skills/foo', 40);
  const scripts = surface(root, 'scripts', 6);
  const cfg = baselined(root, ['skills/foo', 'scripts']);
  remove(scripts, 6);                            // 6 of 46 baseline keys — but 100% of ONE surface
  const reds = check(cfg).findings.filter(f => f.severity === 'red');
  assert.equal(reds.length, 1, JSON.stringify(reds));
  assert.equal(reds[0].path, path.join(root, 'scripts'));
  assert.equal(reds[0].baseline, 6, 'the large intact surface leaked into the small one\'s census');
});

// An unreadable directory removes its children from the walk exactly as a deletion does. Reporting
// a permissions error as "gone from disk" sends the operator to restore files nobody deleted — the
// wrong-fix class this repo keeps naming, and the same lesson homeState() took for its own guard.
test('an unreadable surface is not reported as a deletion', (t) => {
  const root = tmp('hh-wu-');
  const d = surface(root, 'scripts', 8);
  const cfg = baselined(root, ['scripts']);
  fs.chmodSync(d, 0o000);
  let readable = true; try { fs.readdirSync(d); } catch { readable = false; }
  if (readable) { fs.chmodSync(d, 0o755); return t.skip('cannot make a dir unreadable here (running as root?)'); }
  const r = check(cfg);
  fs.chmodSync(d, 0o755);
  assert.ok(!r.findings.some(f => /wholesale deletion/.test(f.symptom)),
    `a chmod 000 was reported as an rm -rf: ${JSON.stringify(r.findings, null, 1)}`);
  assert.ok(r.findings.length, 'the unreadable surface must still drift-report');
});

// ROW ORDERING. The three drift classes were concatenated changed→added→removed, so a surface with
// 60 changed files starved `removed` out of the 40-row cap entirely — the class that carries
// deletions, and now the evidence a reader needs for the red above.
test('the 40-row cap interleaves the classes, so deletions are never starved out', () => {
  const root = tmp('hh-wi-');
  const d = surface(root, 'scripts', 60, 'before');
  const gone = surface(root, 'scripts', 6, 'doomed');   // f0..f5 rewritten, still 60 files
  const cfg = baselined(root, ['scripts']);
  for (let i = 6; i < 60; i++) fs.writeFileSync(path.join(d, `f${i}.sh`), 'after');
  remove(gone, 6);
  const r = check(cfg);
  const rows = r.findings.filter(f => f.severity === 'yellow');
  assert.equal(rows.length, 41, '40 capped rows + the truncation summary');
  assert.equal(r.findings.filter(f => /gone from disk/.test(f.symptom)).length, 6,
    'every deletion must survive a cap filled by 54 content changes');
  assert.match(rows[40].symptom, /60 manifest drifts total \(list truncated, not dropped\)/);
});
