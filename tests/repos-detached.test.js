const { test } = require('node:test');
const assert = require('node:assert');
const check = require('../checks/repos.js');
const { detachedHead } = require('../checks/repos.js');
const { soloRepo, trackedRepo, detachedRepo, unbornRepo } = require('./helpers/git-repos.js');

// `detachedOk` — the escape hatch for a repo that is detached ON PURPOSE (a pinned checkout, a
// bisect parked mid-session, a release tag kept out). Without it such a row sits at a permanent,
// unfixable red, and a red nobody can clear is how every OTHER red in the report gets skimmed past.
//
// REAL git fixtures throughout: the whole value of the no-upstream discrimination is that it matches
// what git actually prints, and a synthetic stderr string only proves the regex matches itself.
const upstreamReds = findings => findings.filter(f => /no upstream configured/.test(f.symptom));

test('detachedHead() answers the question directly, on every branch shape', () => {
  assert.equal(detachedHead(detachedRepo()), true);
  assert.equal(detachedHead(soloRepo()), false);
  assert.equal(detachedHead(trackedRepo()), false);
  // an UNBORN branch is on a branch — `symbolic-ref` prints refs/heads/main before any commit
  // exists. Conflating it with detached would silence an empty repo's genuine no-upstream red.
  assert.equal(detachedHead(unbornRepo()), false);
});

// The DEFAULT is unchanged, byte for byte. lib/registry.js keys identity on sha256(`path|symptom`)
// and this exact string is open on the live registry today, so a detached-specific reword would
// write a false `resolved` line and re-announce the same defect as new.
test('without the key, a detached repo still reds under the UNCHANGED symptom', () => {
  const r = check({ repos: [{ path: detachedRepo() }] });
  const reds = upstreamReds(r.findings);
  assert.equal(reds.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(reds[0].severity, 'red');
  assert.equal(reds[0].symptom, 'no upstream configured — this work cannot leave this machine');
  assert.equal(r.inspected, 3);
});

test('detachedOk silences a deliberately detached repo, and still counts every probe', () => {
  const r = check({ repos: [{ path: detachedRepo(), detachedOk: true }] });
  assert.deepEqual(r.findings, [], JSON.stringify(r.findings, null, 1));
  // The probe budget is unchanged: a silenced finding is never an uninspected one, or
  // lib/contract.js would read a one-repo sweep as a vacuous pass and FAIL it.
  assert.equal(r.inspected, 3);
});

// NARROW ON BOTH AXES. The hatch is opt-in per row AND conditional on the repo actually being
// detached — a row that carries the key while sitting on a branch with no upstream is a different
// defect with a one-command fix (`git push -u`), and must keep saying so.
test('detachedOk does NOT silence a branch that simply has no upstream', () => {
  const r = check({ repos: [{ path: soloRepo(), detachedOk: true }] });
  const reds = upstreamReds(r.findings);
  assert.equal(reds.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(reds[0].severity, 'red');
});

test('detachedOk changes nothing for a healthy tracked repo', () => {
  assert.deepEqual(check({ repos: [{ path: trackedRepo(), detachedOk: true }] }).findings, []);
});

// `detachedOk: false` and a missing key must behave identically — `=== true` rather than a truthy
// test, so a config typo (`"detachedOk": "yes"`) cannot silently disable the check.
test('only a literal true opts in', () => {
  for (const value of [false, undefined, 'yes', 1, null]) {
    const r = check({ repos: [{ path: detachedRepo(), detachedOk: value }] });
    assert.equal(upstreamReds(r.findings).length, 1, `detachedOk: ${JSON.stringify(value)} silenced the red`);
  }
});
