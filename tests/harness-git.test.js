const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const check = require('../checks/harness-git.js');
const { parsePorcelainZ } = check;
const { git, tmp, soloRepo, trackedRepo, commits } = require('./helpers/git-repos.js');

// Every fixture is a throwaway repo in os.tmpdir(); no test here may probe the operator's real
// ~/.claude (repos.test.js's rule — a test that passes only on one machine is not a test).
const dirtyOf = r => r.findings.filter(f => /repo dirty/.test(f.symptom));
const ghostOf = r => r.findings.filter(f => /missing on disk/.test(f.symptom));

function seeded(files) {
  const repo = soloRepo();
  fs.mkdirSync(path.join(repo, 'rules'), { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(repo, 'rules', name), body);
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'seed');
  return repo;
}

test('dirty file and tracked-but-deleted file are findings', () => {
  const repo = seeded({ 'a.md': 'x' });
  fs.rmSync(path.join(repo, 'rules/a.md'));           // tracked, deleted on disk
  fs.writeFileSync(path.join(repo, 'stray.txt'), 'z'); // untracked dirt
  const r = check({ harnessRepo: repo });
  assert.ok(r.inspected >= 2);
  assert.ok(r.findings.some(f => /missing on disk/.test(f.symptom)));
  assert.ok(r.findings.some(f => /dirty/.test(f.symptom)));
});

// --- hardening round: -z parsing, delete dedupe, caps, stable symptoms, dirtyExempt ---

test('a renamed path with spaces is ONE finding on the new path, never a quoted string', () => {
  // Without -z git emits `R  "rules/my file.md" -> "rules/renamed file.md"`, and slice(3) hands the
  // operator a path with literal quotes and an arrow in it that nothing on disk matches.
  const repo = seeded({ 'my file.md': 'x' });
  git(repo, 'mv', 'rules/my file.md', 'rules/renamed file.md');
  const dirty = dirtyOf(check({ harnessRepo: repo }));
  assert.equal(dirty.length, 1, JSON.stringify(dirty, null, 1));
  assert.equal(dirty[0].path, `${repo}/rules/renamed file.md`);
  assert.ok(!/["]|->/.test(dirty[0].path), `unquoting never ran: ${dirty[0].path}`);
  assert.ok(fs.existsSync(dirty[0].path), 'a finding path the operator cannot open is not a finding');
  // the ORIGINAL path is consumed, never re-read as a status line with a fabricated code
  assert.ok(!dirty.some(f => /my file\.md/.test(f.path)));
});

test('the rename pair is consumed even when the old path looks like a status record', () => {
  // `rules/x.md` truncated to two chars is `ru`, which a naive parser reads as a status code and
  // `slice(3)` turns into a phantom path. Unit-level so the shape is pinned without a fixture.
  const recs = parsePorcelainZ('R  rules/new.md\0rules/old.md\0 M rules/plain.md\0');
  assert.deepEqual(recs.map(r => r.file), ['rules/new.md', 'rules/plain.md']);
  assert.deepEqual(recs.map(r => r.code), ['R', 'M']);
  assert.deepEqual(parsePorcelainZ('').map(r => r.file), []);
  assert.deepEqual(parsePorcelainZ('C  a\0b\0').map(r => r.file), ['a']); // copies pair too
});

test('a deleted file is ONE red, not a red plus a duplicate yellow', () => {
  // UNSTAGED delete: the path is still in the index, so ls-files lists it AND status reports ` D`.
  const repo = seeded({ 'gone.md': 'x' });
  fs.rmSync(path.join(repo, 'rules/gone.md'));
  const r = check({ harnessRepo: repo });
  assert.equal(ghostOf(r).length, 1);
  assert.equal(ghostOf(r)[0].severity, 'red');
  assert.deepEqual(dirtyOf(r), [], 'the ` D` line duplicated the ghost red under a second id');
});

test('a STAGED delete has no ghost row, so its dirty line must survive', () => {
  // The asymmetry the ghost-set dedupe exists for: `git rm --cached` drops the path from the index,
  // so ls-files no longer lists it and the dirty line is the ONLY report of that deletion.
  // Keying the dedupe on the `D` status code instead would silence it entirely.
  const repo = seeded({ 'staged.md': 'x' });
  git(repo, 'rm', '--cached', 'rules/staged.md');
  fs.rmSync(path.join(repo, 'rules/staged.md'));
  const r = check({ harnessRepo: repo });
  assert.deepEqual(ghostOf(r), []);
  assert.equal(dirtyOf(r).length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(dirtyOf(r)[0].path, `${repo}/rules/staged.md`);
});

test('a mass deletion is capped at 40 reds with the true total in a non-hashed field', () => {
  const files = {};
  for (let i = 0; i < 45; i++) files[`g${i}.md`] = 'x';
  const repo = seeded(files);
  fs.rmSync(path.join(repo, 'rules'), { recursive: true });
  const r = check({ harnessRepo: repo });
  const ghosts = ghostOf(r);
  assert.equal(ghosts.length, 41, '40 capped findings + 1 truncation summary');
  const total = ghosts.find(f => /truncated, not dropped/.test(f.symptom));
  assert.equal(total.ghostCount, 45);
  assert.ok(!/\b45\b/.test(total.symptom), 'the count belongs in the field, not the hashed text');
  assert.equal(r.inspected, 47, "45 deleted + soloRepo's a.txt + the upstream probe");
});

test('counts ride as non-hashed fields so an unfixed defect keeps ONE registry id', () => {
  const { fid } = require('../lib/registry.js');
  const repo = trackedRepo(); commits(repo, 3);
  const three = check({ harnessRepo: repo }).findings.find(f => /unpushed/.test(f.symptom));
  assert.equal(three.severity, 'yellow');
  assert.equal(three.ahead, 3);
  assert.ok(!/\b3\b/.test(three.symptom), `count leaked into the hashed text: ${three.symptom}`);
  commits(repo, 4);                                   // 7 total ⇒ past AHEAD_RED, still one defect
  const seven = check({ harnessRepo: repo }).findings.find(f => /unpushed/.test(f.symptom));
  assert.equal(seven.severity, 'red');
  assert.equal(seven.ahead, 7);
  assert.equal(fid(seven), fid(three), 'the id moved with the count — the notifier would re-fire');
});

test('dirtyExempt silences a derived file without hiding it from inspected', () => {
  // rules/generated-example.md is rewritten by the machine's own generator script on every SessionStart, so
  // reporting it is a permanent WARN — the state that trains an operator to ignore a check.
  const repo = seeded({ 'generated-example.md': 'generated' });
  fs.writeFileSync(path.join(repo, 'rules/generated-example.md'), 'regenerated this session');
  const loud = check({ harnessRepo: repo });
  assert.equal(dirtyOf(loud).length, 1, 'fixture defect: the file must be dirty to begin with');

  const quiet = check({ harnessRepo: repo, dirtyExempt: ['rules/generated-example.md'] });
  assert.deepEqual(dirtyOf(quiet), []);
  assert.equal(quiet.inspected, loud.inspected, 'an exempt file is silenced, never uncounted');
  // exemption is exact-path, never a prefix or a basename — a sibling stays loud
  fs.writeFileSync(path.join(repo, 'rules/generated-example.md.bak'), 'x');
  assert.equal(dirtyOf(check({ harnessRepo: repo, dirtyExempt: ['rules/generated-example.md'] })).length, 1);
});

test('a repo path containing a space survives every probe (argv array, never a shell string)', () => {
  const box = tmp('hg-space');
  const repo = path.join(box, 'my harness');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main', '.');
  fs.writeFileSync(path.join(repo, 'a.md'), 'x');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'x');
  const r = check({ harnessRepo: repo });
  assert.equal(r.inspected, 2); // 1 tracked file + the upstream probe
  // no upstream on a lone repo — that red, and nothing else, is the expected output
  assert.deepEqual(r.findings.map(f => f.symptom), ['no upstream configured — backups cannot leave this machine']);
});
