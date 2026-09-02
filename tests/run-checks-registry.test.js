const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const { miniBox, run, rows, reportFor, changeSection } = require('./helpers/mini-box.js');
const { localDate } = require('../lib/report.js');

// The registry LIFECYCLE ACROSS RUNS — the orchestrator's hardest contract and the one every
// single-run test is blind to. "Resolved" must mean A CHECK LOOKED AND DID NOT FIND IT; every test
// here is a way that invariant was violated. Split from run-checks.test.js (CLI contract) by
// responsibility, not size.
// LAST WINS, exactly as lib/registry.js load() does. The log is append-only, so a finding that was
// opened and later resolved has BOTH lines on disk; reading the raw lines would count it as still
// open forever and quietly invert these assertions.
function latest(box) {
  const m = new Map();
  for (const r of rows(box)) m.set(r.id, r);
  return [...m.values()];
}
const openRows = box => latest(box).filter(r => r.state === 'open');
// Raw lines here on purpose: the question is "was a resolution WRITTEN by this run", and an
// append-only log answers that only if nothing collapses it.
const resolvedRows = box => rows(box).filter(r => r.state === 'resolved');

test('the same world twice is one open row per finding, never two', () => {
  const box = miniBox();
  assert.equal(run(['--leg=launchd', '--no-notify'], {}, box).status, 2);
  const opened = openRows(box);
  assert.ok(opened.length >= 1);

  assert.equal(run(['--leg=launchd', '--no-notify'], {}, box).status, 2);
  assert.deepEqual(openRows(box).map(r => r.id).sort(), opened.map(r => r.id).sort(),
    'the second identical run minted new open rows — the notifier would re-fire nightly');
  assert.match(changeSection(box, 'launchd', localDate()), /_none — same world as the previous run\._/);
});

test('alternating legs share a registry without false clear/reopen storms', () => {
  // The two legs share state/registry.jsonl, and launchd deliberately skips `repos` (no TCC grant
  // for ~/Desktop). Resolving against every stored row meant each launchd run CLEARED all the repos
  // findings and the next session run re-announced them. Measured on a real box: every repo finding
  // cleared and reopened on each alternation, so a full round trip of notifier lines per pair of
  // runs, about a world that never changed.
  const box = miniBox();
  const sweep = leg => {
    run([`--leg=${leg}`, '--no-notify'], {}, box);
    return changeSection(box, leg, localDate());
  };
  sweep('session');
  assert.match(reportFor(box, 'session', localDate()), /repos/);
  assert.ok(openRows(box).some(r => r.check === 'repos'), 'the check name is not persisted on open rows');

  const second = sweep('launchd');
  assert.deepEqual(resolvedRows(box), [], 'the launchd leg cleared findings it never looked for');
  assert.match(second, /_none — same world as the previous run\._/);

  const third = sweep('session');
  assert.ok(!/\*\*NEW\*\*/.test(third), `the session leg re-announced findings that were never gone:\n${third}`);
  assert.match(third, /_none — same world as the previous run\._/);
});

// THE FIXTURE MUST BE REPAIRED MID-TEST, or these two tests pass under their own reversion.
// The mini-box files are plain tmpdir paths, readable on every leg — so if the check WERE back on
// the launchd roster it would simply re-raise the same finding, `current` would still contain it,
// and "nothing was resolved" would hold for the wrong reason. Repairing the defect first makes the
// launchd run find nothing, which is precisely when an on-roster check resolves the row. Reverting
// either roster move now fails the corresponding test. (The real-world condition is stronger still:
// on launchd the check cannot run at all, because the paths it would read wedge in open().)
test('a launchd run never clears a two-homes finding — the reason it is its own check name', () => {
  // T11: every mirrorPairs truth lives under ~/Desktop, and a launchd job's readdir()
  // there blocks forever, so the pair comparison CANNOT run on that leg. Had the pairs stayed inside
  // `manifest`, that check would still have been non-vacuous on launchd (its inspected is dominated
  // by the ~/.claude drift walk), so `looked` would include it and every pair finding would be
  // CLEARED each morning and re-announced by the next session run.
  const box = miniBox();
  run(['--leg=session', '--no-notify'], {}, box);
  const pairRows = openRows(box).filter(r => r.check === 'two-homes');
  assert.equal(pairRows.length, 1, `pair finding not attributed to two-homes: ${JSON.stringify(openRows(box))}`);
  assert.match(pairRows[0].symptom, /copy stale vs truth/);

  fs.copyFileSync(box.pair.truth, box.pair.copy);   // the pair now agrees: two-homes would find NOTHING
  run(['--leg=launchd', '--no-notify'], {}, box);
  assert.deepEqual(resolvedRows(box), [], 'the launchd leg cleared a pair finding it cannot even read');
  assert.match(changeSection(box, 'launchd', localDate()), /_none — same world as the previous run\._/);

  // POSITIVE CONTROL: the row is resolvable — by the leg that can actually look. Without this, the
  // assertion above could pass on a row that nothing could ever clear.
  run(['--leg=session', '--no-notify'], {}, box);
  assert.deepEqual(resolvedRows(box).map(r => r.id), pairRows.map(r => r.id),
    'the session leg failed to clear a pair that is now identical');
});

test('a launchd run never clears a skills-lint finding either — same TCC scoping, via symlinks', () => {
  // skills-lint reaches ~/Desktop only through the symlinked skills it follows by design, which
  // is why it wedged the run AFTER two-homes was fixed. Moving it re-keys nothing (the check name is
  // unchanged); what must hold is that launchd stops being able to resolve its rows.
  const box = miniBox();
  run(['--leg=session', '--no-notify'], {}, box);
  const lintRows = openRows(box).filter(r => r.check === 'skills-lint');
  assert.equal(lintRows.length, 1, `no skills-lint row: ${JSON.stringify(openRows(box))}`);
  assert.match(lintRows[0].symptom, /ambiguous_short_description/);

  fs.writeFileSync(box.thinSkill, `---\ndescription: ${'d'.repeat(80)}\n---\n\n# thin\n`);
  run(['--leg=launchd', '--no-notify'], {}, box);
  assert.deepEqual(resolvedRows(box), [], 'the launchd leg cleared a skills-lint finding it no longer looks for');
  assert.deepEqual(openRows(box).filter(r => r.check === 'skills-lint').map(r => r.id), lintRows.map(r => r.id),
    'skills-lint rows were re-keyed or dropped by the roster move');

  run(['--leg=session', '--no-notify'], {}, box);
  assert.deepEqual(resolvedRows(box).map(r => r.id), lintRows.map(r => r.id),
    'the session leg failed to clear a description that is no longer thin');
});

test('a CRASHED check neither resolves nor re-announces its own findings', () => {
  // lib/contract.js CONTAINS a crash and returns a normal result, so the crashed check is still on
  // the leg ROSTER while its real findings are simply absent from `current`. Scoping on the roster
  // therefore cleared them: measured on the real box, a harness-git crash emitted a false
  // `CLEARED ~/.claude — unpushed backup commits` and the recovery run re-announced it as NEW. One
  // transient git throw under T11's schedule is enough to fire that pair.
  //
  // A GENUINE crash, not a clean FAIL: harness-git's first `git ls-files` throws on a non-repo path
  // and nothing in the module catches it, so contract.js's crash branch is what produces the result.
  const box = miniBox();
  const cfg = JSON.parse(fs.readFileSync(box.configFile, 'utf8'));
  const notGit = path.join(box.box, 'plain-dir');
  fs.mkdirSync(notGit, { recursive: true });
  const crashCfg = path.join(box.box, 'crash-config.json');
  fs.writeFileSync(crashCfg, JSON.stringify({ ...cfg, harnessRepo: notGit }));

  run(['--leg=launchd', '--no-notify'], {}, box);
  const opened = openRows(box).filter(r => r.check === 'harness-git');
  assert.ok(opened.length >= 1, 'fixture defect: harness-git must raise a finding that could be cleared');

  const crashed = run(['--leg=launchd', '--no-notify'], { HH_CONFIG: crashCfg }, box);
  assert.equal(crashed.status, 2);
  const md = reportFor(box, 'launchd', localDate());
  assert.match(md, /check crashed:/, 'fixture defect: harness-git did not actually crash');
  assert.match(md, /\| harness-git \| FAIL \| 0 \|/, 'a contained crash must report inspected 0');
  assert.deepEqual(resolvedRows(box), [], 'the crashed check cleared findings it never looked for');
  assert.ok(!/\*\*CLEARED\*\*/.test(changeSection(box, 'launchd', localDate())));

  run(['--leg=launchd', '--no-notify'], {}, box);   // recovered
  const after = changeSection(box, 'launchd', localDate());
  assert.ok(!/\*\*NEW\*\*/.test(after), `re-announced its own findings after recovery:\n${after}`);
  assert.deepEqual(openRows(box).filter(r => r.check === 'harness-git').map(r => r.id).sort(),
    opened.map(r => r.id).sort());
});

test('a check that inspected nothing does not clear the findings it never counted', () => {
  // The third way a check fails to look, and the reason `inspected > 0` is the discriminator rather
  // than sniffing for a `check crashed:` symptom: an emptied config section is a vacuous run, not
  // evidence that anything was fixed.
  const box = miniBox();
  const cfg = JSON.parse(fs.readFileSync(box.configFile, 'utf8'));
  run(['--leg=session', '--no-notify'], {}, box);
  const repoRows = openRows(box).filter(r => r.check === 'repos');
  assert.ok(repoRows.length >= 1, 'fixture defect: repos must raise a finding');

  const emptied = path.join(box.box, 'no-repos.json');
  fs.writeFileSync(emptied, JSON.stringify({ ...cfg, repos: [] }));
  run(['--leg=session', '--no-notify'], { HH_CONFIG: emptied }, box);
  assert.match(reportFor(box, 'session', localDate()), /\| repos \| FAIL \| 0 \|/);
  assert.deepEqual(resolvedRows(box), [], 'a vacuous repos run cleared the findings it never counted');
});

test('a torn trailing registry line is skipped with a warning, never a crash', () => {
  const box = miniBox();
  assert.equal(run(['--leg=launchd', '--no-notify'], {}, box).status, 2);
  fs.appendFileSync(path.join(box.state, 'registry.jsonl'), '{"id":"deadbeef","state":"op'); // SIGKILL mid-append
  const r = run(['--leg=launchd', '--no-notify'], {}, box);
  assert.equal(r.status, 2, `a half-written line killed the run: ${r.stderr}`);
  assert.match(r.stderr, /torn trailing line/);
});
