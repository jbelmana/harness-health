const { test } = require('node:test');
const assert = require('node:assert');
const check = require('../checks/fleet.js');
const { parseLaunchctl, ownsLabel, normalizePrefixes } = check;

// Label OWNERSHIP, split out of fleet.test.js when it crossed the file-size line. Everything here
// answers one question — WHICH launchd labels are this operator's — and that question is now config
// (`ownedLaunchdPrefixes`), not a literal in the check. A misconfigured roster must never present
// as a clean sweep, so the empty case is the loudest test in the file.

test('a prefix owns a label only up to the separating dot', () => {
  const p = normalizePrefixes(['com.acme'], []);
  assert.deepEqual(p, ['com.acme.'], 'a missing trailing dot is normalized in, not half-matched');
  assert.ok(ownsLabel(p, 'com.acme.thing'));
  assert.ok(!ownsLabel(p, 'com.acmecorp.thing'), 'a longer vendor name must not be adopted');
  assert.ok(!ownsLabel([], 'com.acme.thing'), 'an empty roster owns nothing');
});

test('a malformed ownedLaunchdPrefixes is a loud config defect that polices nothing', () => {
  for (const bad of ['x', 42, {}]) {
    const findings = [];
    assert.deepEqual(normalizePrefixes(bad, findings), []);
    assert.equal(findings.length, 1, `${JSON.stringify(bad)} raised ${findings.length} findings`);
    assert.equal(findings[0].severity, 'red');
    assert.match(findings[0].symptom, /ownedLaunchdPrefixes/);
  }
  // A bad entry poisons only ITSELF — the well-formed sibling still polices.
  const findings = [];
  assert.deepEqual(normalizePrefixes(['com.ok.', 7, '  '], findings), ['com.ok.']);
  assert.equal(findings.length, 2);
  assert.ok(findings.every(f => f.severity === 'red'));
  // Omitted entirely is silent HERE; parseLaunchctl is where an empty roster becomes the red.
  const none = [];
  assert.deepEqual(normalizePrefixes(undefined, none), []);
  assert.deepEqual(none, []);
});

// The two silent-green flavours must not collapse into one message: "you configured nothing" and
// "your prefixes matched nothing" need different operator actions, and only the first is a config
// defect presenting as a PASS — the exact failure this repo exists to catch, aimed at its own config.
test('no configured prefixes is a RED config defect, not the unloaded-fleet yellow', () => {
  const { rows, findings } = parseLaunchctl('PID\tStatus\tLabel\n1\t0\tcom.apple.a\n', {}, []);
  assert.equal(rows.length, 1);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'red');
  assert.match(findings[0].symptom, /ownedLaunchdPrefixes/);
  assert.ok(!/matched nothing/.test(findings[0].symptom), 'the two flavours must read differently');
});

test('configured prefixes that match nothing stay the unloaded-fleet yellow', () => {
  const { findings } = parseLaunchctl('PID\tStatus\tLabel\n1\t0\tcom.apple.a\n', {}, ['com.acme.']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'yellow');
  assert.match(findings[0].symptom, /matched nothing/);
  assert.match(findings[0].symptom, /com\.acme\./, 'the message names the roster that missed');
});

// A row with no rows at all is the probe-failure path, not an ownership question: an empty listing
// must not manufacture either verdict, because there is nothing to have owned.
test('an empty listing raises neither ownership finding', () => {
  assert.deepEqual(parseLaunchctl('', {}, []).findings, []);
  assert.deepEqual(parseLaunchctl('PID\tStatus\tLabel\n', {}, ['com.acme.']).findings, []);
});
