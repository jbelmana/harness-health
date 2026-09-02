const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { twoHomes } = require('../checks/manifest.js');
const { runCheck } = require('../lib/contract.js');

// The two-homes rule, split out of manifest.test.js by responsibility (the 200-LOC rule forced the
// question; the answer was already there — walk/promote/drift is one concern, live-vs-pack mirror
// comparison is another). Everything here exercises twoHomes() alone.
//
//   hash equal          => ok
//   differ, copy newer  => RED    (a forward-sync from truth would destroy live work)
//   differ, truth newer => yellow (the copy is merely stale)
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const backdate = p => fs.utimesSync(p, new Date(Date.now() - 9e6), new Date(Date.now() - 9e6));

test('two-homes: copy newer than truth is red', () => {
  const dir = tmp('hh-t-');
  const truth = path.join(dir, 't.js'); const copy = path.join(dir, 'c.js');
  fs.writeFileSync(truth, 'v1'); fs.writeFileSync(copy, 'v2');
  backdate(truth);
  const f = twoHomes([{ truth, copy }]);
  assert.equal(f.findings[0].severity, 'red');
  assert.match(f.findings[0].symptom, /newer than declared source of truth/);
});

test('two-homes: equal hashes are ok, truth-newer is yellow', () => {
  const dir = tmp('hh-e-');
  const same = ['s1', 's2'].map(n => { const p = path.join(dir, n); fs.writeFileSync(p, 'same'); return p; });
  const truth = path.join(dir, 't2'); const copy = path.join(dir, 'c2');
  fs.writeFileSync(copy, 'old'); fs.writeFileSync(truth, 'new');
  backdate(copy);
  const r = twoHomes([{ truth: same[0], copy: same[1] }, { truth, copy }]);
  assert.equal(r.inspected, 2);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'yellow');
  assert.match(r.findings[0].symptom, /copy stale vs truth/);
});

// The live-vs-pack pairs this rule exists for (pulse, rec) are skill DIRECTORIES, not files.
test('two-homes: directory homes compare by content, copy-newer dir is red', () => {
  const root = tmp('hh-d-');
  const mk = (n, body) => { const d = path.join(root, n); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'SKILL.md'), body); return d; };
  const same = [mk('t1', 'same'), mk('c1', 'same')];
  const truth = mk('t2', 'v1'); const copy = mk('c2', 'v2');
  backdate(path.join(truth, 'SKILL.md')); backdate(truth);
  const r = twoHomes([{ truth: same[0], copy: same[1] }, { truth, copy }]);
  assert.equal(r.inspected, 2);
  assert.equal(r.findings.length, 1, 'identical dir homes must be ok despite different dir names');
  assert.equal(r.findings[0].severity, 'red');
  assert.match(r.findings[0].symptom, /forward-sync would destroy it/);
});

test('two-homes: a .DS_Store in the copy is not RED', () => {
  const root = tmp('hh-ds-');
  const mk = n => { const p = path.join(root, n); fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'SKILL.md'), 'body'); return p; };
  const truth = mk('t'); const copy = mk('c');
  backdate(path.join(truth, 'SKILL.md')); backdate(truth);
  fs.writeFileSync(path.join(copy, '.DS_Store'), 'finder junk');  // newest thing in the pair
  fs.writeFileSync(path.join(copy, '.SKILL.md.swp'), 'vim junk');
  const r = twoHomes([{ truth, copy }]);
  assert.equal(r.findings.length, 0, `junk files must not read as authored drift: ${JSON.stringify(r.findings)}`);
});

// The MTIME HALF, which the .DS_Store test above never reaches: identical bodies short-circuit at
// `t.hash === c.hash`, so the junk exclusion is only proven where the hashes genuinely DIVERGE and
// the mtime comparison is what decides red-vs-yellow.
test('two-homes: truth-newer divergence stays yellow even with fresh junk in the copy', () => {
  const root = tmp('hh-mt-');
  const mk = (n, body) => { const d = path.join(root, n); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'SKILL.md'), body); return d; };
  const truth = mk('t', 'v2-authored-later');
  const copy = mk('c', 'v1-stale');
  backdate(path.join(copy, 'SKILL.md')); backdate(copy);          // the copy is genuinely older
  fs.writeFileSync(path.join(copy, '.DS_Store'), 'finder junk');  // …but its junk is brand new
  const r = twoHomes([{ truth, copy }]);
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings));
  assert.equal(r.findings[0].severity, 'yellow',
    'a Finder file made the copy the newest member and faked a destructive-drift red');
  assert.match(r.findings[0].symptom, /copy stale vs truth/);
  // …and the mtime branch still fires when the COPY really is the newer authored side
  const truth2 = mk('t2', 'v1'); const copy2 = mk('c2', 'v2');
  backdate(path.join(truth2, 'SKILL.md')); backdate(truth2);
  assert.equal(twoHomes([{ truth: truth2, copy: copy2 }]).findings[0].severity, 'red');
});

test('two-homes: unreadable directory home is yellow, never a false red', (t) => {
  const root = tmp('hh-u-');
  const mk = (n, body) => { const d = path.join(root, n); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'a'), body); return d; };
  const truth = mk('t', 'x'); const copy = mk('c', 'y');
  backdate(path.join(truth, 'a')); backdate(truth);
  fs.chmodSync(copy, 0o000);
  let readable = true; try { fs.readdirSync(copy); } catch { readable = false; }
  if (readable) { fs.chmodSync(copy, 0o755); return t.skip('cannot make a dir unreadable here (running as root?)'); }
  const r = twoHomes([{ truth, copy }]);
  fs.chmodSync(copy, 0o755);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'yellow', 'a permissions error must not read as destructive drift');
  assert.match(r.findings[0].symptom, /could not be compared/);
});

// The junk filter exists to keep .DS_Store out of the HASH. Running the UNREADABLE guard AFTER it
// meant an unreadable entry whose NAME matched JUNK was filtered away before the guard could see
// it — the tree hashed partially, diverged from its twin, fell through to the mtime branch and
// reported a destructive-drift RED over a permissions error. The guard now runs on the unfiltered
// map, which also subsumes the old separate `m[root]` test.
test('two-homes: an unreadable dir with a JUNK-shaped name is yellow, not a false red', (t) => {
  const root = tmp('hh-ju-');
  const mk = n => { const d = path.join(root, n); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'SKILL.md'), 'same'); return d; };
  const truth = mk('t'); const copy = mk('c');
  const junkNamed = path.join(copy, 'notes~');   // matches JUNK (/~$/) AND is a real directory
  fs.mkdirSync(junkNamed);
  fs.writeFileSync(path.join(junkNamed, 'inner.md'), 'content that would change the hash');
  fs.chmodSync(junkNamed, 0o000);
  let readable = true; try { fs.readdirSync(junkNamed); } catch { readable = false; }
  if (readable) { fs.chmodSync(junkNamed, 0o755); return t.skip('cannot make a dir unreadable here (running as root?)'); }
  backdate(path.join(truth, 'SKILL.md')); backdate(truth);  // truth older ⇒ the mtime branch would RED
  const r = twoHomes([{ truth, copy }]);
  fs.chmodSync(junkNamed, 0o755);
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings));
  assert.equal(r.findings[0].severity, 'yellow', 'a junk-named unreadable dir escaped the guard');
  assert.match(r.findings[0].symptom, /could not be compared/);
});

// --- the CHECK MODULE (checks/two-homes.js), as distinct from the algorithm above ---
test('two-homes check(): reads config.mirrorPairs, and an empty list is vacuous, never green', () => {
  const check = require('../checks/two-homes.js');
  const dir = tmp('hh-cm-');
  const truth = path.join(dir, 't'); const copy = path.join(dir, 'c');
  fs.writeFileSync(truth, 'v1'); fs.writeFileSync(copy, 'v2'); backdate(truth);
  const r = check({ mirrorPairs: [{ name: 'demo', truth, copy }] });
  assert.equal(r.inspected, 1, 'the check did not read config.mirrorPairs');
  assert.equal(r.findings[0].severity, 'red');
  // The pairs ARE this check — "no pairs" is a config defect or a roster mistake, and lib/contract.js
  // turns inspected 0 into a red. A green run over nothing is the failure this repo exists to stop.
  for (const cfg of [{ mirrorPairs: [] }, {}, undefined]) {
    assert.equal(check(cfg).inspected, 0, JSON.stringify(cfg));
    assert.equal(runCheck('two-homes', () => check(cfg)).status, 'FAIL', JSON.stringify(cfg));
  }
});

test('two-homes: a missing truth is red and a missing copy is yellow', () => {
  const root = tmp('hh-ms-');
  const real = path.join(root, 'real'); fs.writeFileSync(real, 'x');
  const gone = path.join(root, 'nope');
  const noTruth = twoHomes([{ truth: gone, copy: real }]);
  assert.equal(noTruth.findings[0].severity, 'red');
  assert.match(noTruth.findings[0].symptom, /source of truth missing/);
  const noCopy = twoHomes([{ truth: real, copy: gone }]);
  assert.equal(noCopy.findings[0].severity, 'yellow');
  assert.match(noCopy.findings[0].symptom, /never installed/);
  assert.equal(noCopy.inspected, 1, 'a broken pair is still an inspected pair');
});
