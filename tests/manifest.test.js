const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { buildManifest, compare } = require('../checks/manifest.js');

// The walk / baseline / promote / drift half of the manifest check. The two-homes mirror rule is a
// separate concern and lives in manifest-two-homes.test.js.
test('changed file appears as drift against baseline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-m-'));
  fs.writeFileSync(path.join(dir, 'a.sh'), 'one');
  const base = buildManifest([dir]);
  fs.writeFileSync(path.join(dir, 'a.sh'), 'two');
  const r = compare(base, buildManifest([dir]));
  assert.equal(r.changed.length, 1);
});

const check = require('../checks/manifest.js');
const { promote, globEntries, PromoteRefused, UNREADABLE } = require('../checks/manifest.js');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const backdate = p => fs.utimesSync(p, new Date(Date.now() - 9e6), new Date(Date.now() - 9e6));

// --- FIM discipline: the scheduled run must never write its own baseline ---
test('missing baseline is red and check does NOT self-promote', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-b-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'a.sh'), 'x');
  const baselineFile = path.join(root, 'manifest.sha256');
  const r = check({ manifestRoot: root, manifestGlobs: ['scripts'], baselineFile, mirrorPairs: [] });
  assert.ok(r.findings.some(f => f.severity === 'red' && /no baseline — run --promote once, deliberately/.test(f.symptom)));
  assert.equal(fs.existsSync(baselineFile), false, 'check() wrote a baseline — FIM discipline violated');
  assert.ok(r.inspected >= 1);
});
test('symlinked entry is recorded by target, never content-hashed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-s-'));
  const target = path.join(dir, 'real'); fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'SKILL.md'), 'body');
  fs.symlinkSync(target, path.join(dir, 'linked'));
  const m = buildManifest([dir]);
  const root = path.basename(dir);
  assert.equal(m[`${root}/linked`], `SYMLINK→${target}`);
  assert.equal(m[`${root}/real/SKILL.md`], require('node:crypto').createHash('sha256').update('body').digest('hex'));
  assert.ok(!Object.keys(m).some(k => k.startsWith(`${root}/linked/`)), 'walk followed a symlink into its target');
});
test('walk skips node_modules and .git', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-k-'));
  for (const d of ['node_modules', '.git']) { fs.mkdirSync(path.join(dir, d)); fs.writeFileSync(path.join(dir, d, 'j'), 'x'); }
  fs.writeFileSync(path.join(dir, 'keep.js'), 'x');
  assert.deepEqual(Object.keys(buildManifest([dir])), [`${path.basename(dir)}/keep.js`]);
});
// --- the split: check() is DRIFT ONLY; the pairs are checks/two-homes.js (T11) ---
// This assertion is inverted from what it was, and the inversion is the point. If `manifest` still
// counted the pairs, it would stay non-vacuous on the launchd leg while being unable to read them —
// and T10's `inspected > 0` scoping would clear every open pair finding every single morning.
test('check() does NOT compare mirror pairs — that identity belongs to two-homes', () => {
  const root = tmp('hh-w-');
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts', 'a.sh'), 'x');
  const baselineFile = path.join(root, 'manifest.sha256');
  const { entries } = promote([path.join(root, 'scripts')], baselineFile);
  const truth = path.join(root, 't.js'); const copy = path.join(root, 'c.js');
  fs.writeFileSync(truth, 'v1'); fs.writeFileSync(copy, 'v2'); backdate(truth);
  const cfg = { manifestRoot: root, manifestGlobs: ['scripts'], baselineFile, mirrorPairs: [{ truth, copy }] };
  const r = check(cfg);
  assert.ok(!r.findings.some(f => /forward-sync would destroy it/.test(f.symptom)),
    'a pair finding still reaches manifest check() output');
  assert.equal(r.inspected, entries, 'mirror pairs are still counted in manifest inspected');
  assert.ok(!r.findings.some(f => /baseline/.test(f.symptom)), 'unexpected baseline drift');
  // …and the pair is not merely dropped on the floor: the other module raises it.
  const pairs = require('../checks/two-homes.js')(cfg);
  assert.equal(pairs.inspected, 1);
  assert.ok(pairs.findings.some(f => f.severity === 'red' && /forward-sync would destroy it/.test(f.symptom)));
});

// --- review round: promote guards, junk skip, glob-keyed paths ---
test('promote refuses to zero the baseline (empty, undefined, all-UNREADABLE)', () => {
  const root = tmp('hh-p-');
  const file = path.join(root, 'manifest.sha256');
  for (const bad of [[], undefined, [path.join(root, 'nope-typo')]]) {
    assert.throws(() => promote(bad, file), PromoteRefused, `promote(${JSON.stringify(bad)}) should refuse`);
  }
  assert.equal(fs.existsSync(file), false, 'a refused promote must not have written anything');
  // the misspelled-glob case is the sneaky one: it yields entries:1, not 0
  const m = require('../checks/manifest.js').buildManifest([path.join(root, 'nope-typo')]);
  assert.deepEqual(Object.values(m), [UNREADABLE]);
});
// A baseline MAY carry UNREADABLE entries — refusing over one bad mode would make the ceremony
// unrunnable — but each one bakes a surface in as unverifiable, and the run that finally reads it
// reports "content changed vs committed baseline" over what was only a permissions fix. Silent was
// the defect; the count is what bin/run-checks.js says out loud while a human is still standing there.
test('promote reports how many entries it baked in as UNREADABLE', (t) => {
  const root = tmp('hh-pu-');
  const d = path.join(root, 'scripts'); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'a.sh'), 'x');
  const locked = path.join(d, 'locked'); fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'b.sh'), 'y');
  fs.chmodSync(locked, 0o000);
  let readable = true; try { fs.readdirSync(locked); } catch { readable = false; }
  if (readable) { fs.chmodSync(locked, 0o755); return t.skip('cannot make a dir unreadable here (running as root?)'); }
  const r = promote([{ dir: d, key: 'scripts' }], path.join(root, 'manifest.sha256'));
  fs.chmodSync(locked, 0o755);
  assert.equal(r.entries, 2);
  assert.equal(r.unreadable, 1);
  // a fully readable surface reports zero, not undefined — the caller branches on this value
  assert.equal(promote([{ dir: d, key: 'scripts' }], path.join(root, 'clean.sha256')).unreadable, 0);
});

test('promote refuses a >50% shrink unless forced', () => {
  const root = tmp('hh-sh-');
  const big = path.join(root, 'big'); fs.mkdirSync(big);
  for (const n of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(big, n), n);
  const small = path.join(root, 'small'); fs.mkdirSync(small);
  fs.writeFileSync(path.join(small, 'a'), 'a');
  const file = path.join(root, 'manifest.sha256');
  assert.equal(promote([big], file).entries, 4);
  assert.throws(() => promote([small], file), /50% shrink/);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).length, 4, 'refused shrink must leave the old baseline intact');
  const forced = promote([small], file, { force: true });
  assert.equal(forced.entries, 1);
  assert.equal(forced.replaced, 4);
});
test('promote writes byte-reproducibly — file parses back to buildManifest output', () => {
  const root = tmp('hh-rp-');
  const d = path.join(root, 'scripts'); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'a.sh'), 'x'); fs.mkdirSync(path.join(d, 'sub'));
  fs.writeFileSync(path.join(d, 'sub', 'b.sh'), 'y');
  const file = path.join(root, 'manifest.sha256');
  promote([d], file);
  const onDisk = fs.readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(onDisk), buildManifest([d]));
  assert.equal(onDisk, JSON.stringify(buildManifest([d]), null, 1) + '\n');
  promote([d], file);
  assert.equal(fs.readFileSync(file, 'utf8'), onDisk, 're-promoting an unchanged surface must be a no-op diff');
});
test('multi-segment globs key on the glob, so finding paths exist on disk', () => {
  const root = tmp('hh-g-');
  fs.mkdirSync(path.join(root, 'skills', 'foo'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packs', 'foo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'foo', 'SKILL.md'), 'v1');
  fs.writeFileSync(path.join(root, 'packs', 'foo', 'SKILL.md'), 'v1');
  const cfg = { manifestRoot: root, manifestGlobs: ['skills/foo', 'packs/foo'], baselineFile: path.join(root, 'm.json'), mirrorPairs: [] };
  const { entries } = globEntries(cfg);
  const keys = Object.keys(buildManifest(entries));
  assert.deepEqual(keys.sort(), ['packs/foo/SKILL.md', 'skills/foo/SKILL.md'], 'basename keying would collide both globs into "foo/"');
  promote(entries, cfg.baselineFile);
  assert.equal(check(cfg).findings.length, 0);
  fs.writeFileSync(path.join(root, 'skills', 'foo', 'SKILL.md'), 'v2');
  const f = check(cfg).findings;
  assert.equal(f.length, 1);
  assert.ok(fs.existsSync(f[0].path), `reported path must exist on disk, got ${f[0].path}`);
  assert.equal(f[0].path, path.join(root, 'skills/foo/SKILL.md'));
});
test('drift list is capped at 40 with a truncation summary, never silently dropped', () => {
  const root = tmp('hh-tr-');
  const d = path.join(root, 'scripts'); fs.mkdirSync(d);
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(d, `f${i}.sh`), 'before');
  const baselineFile = path.join(root, 'manifest.sha256');
  promote([{ dir: d, key: 'scripts' }], baselineFile);
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(d, `f${i}.sh`), 'after');
  const r = check({ manifestRoot: root, manifestGlobs: ['scripts'], baselineFile, mirrorPairs: [] });
  assert.equal(r.findings.length, 41, '40 capped findings + 1 summary');
  assert.match(r.findings[40].symptom, /60 manifest drifts total \(list truncated, not dropped\)/);
  assert.ok(r.findings.every(f => f.severity === 'yellow'));
});
