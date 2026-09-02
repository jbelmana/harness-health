const { test } = require('node:test');
const assert = require('node:assert');
const { runCheck } = require('../lib/contract.js');

test('zero inspection is FAIL, never PASS', () => {
  const r = runCheck('x', () => ({ inspected: 0, findings: [] }));
  assert.equal(r.status, 'FAIL');
  assert.match(r.findings[0].symptom, /zero items/);
});
test('crash is FAIL with the real message', () => {
  const r = runCheck('x', () => { throw new Error('boom\nstack'); });
  assert.equal(r.status, 'FAIL');
  assert.match(r.findings[0].symptom, /boom/);
  assert.doesNotMatch(r.findings[0].symptom, /stack/);
});
test('red finding ⇒ FAIL, yellow-only ⇒ WARN, none ⇒ PASS', () => {
  assert.equal(runCheck('x', () => ({ inspected: 3, findings: [{ severity: 'red', path: 'p', symptom: 's' }] })).status, 'FAIL');
  assert.equal(runCheck('x', () => ({ inspected: 3, findings: [{ severity: 'yellow', path: 'p', symptom: 's' }] })).status, 'WARN');
  assert.equal(runCheck('x', () => ({ inspected: 3, findings: [] })).status, 'PASS');
});

// --- hardening round: the shape the orchestrator renders, and the inputs that used to escape ---

// SCHEMA REGRESSION. bin/run-checks.js renders its table and heartbeat off exactly these five keys;
// a check smuggling a sixth through would be silently dropped there, so the pin lives here where it
// is one assertion instead of a debugging session.
test('runCheck returns exactly the five-key result shape the orchestrator renders', () => {
  const r = runCheck('x', () => ({ inspected: 2, findings: [{ severity: 'yellow', path: 'p', symptom: 's', count: 9 }] }));
  assert.deepEqual(Object.keys(r).sort(), ['check', 'findings', 'inspected', 'ms', 'status']);
  assert.equal(r.check, 'x');
  assert.equal(r.inspected, 2);
  assert.equal(typeof r.ms, 'number');
  assert.ok(Number.isInteger(r.ms) && r.ms >= 0, `ms must be a non-negative integer, got ${r.ms}`);
  // non-hashed extras ride on the FINDING and survive untouched — that is the sanctioned side channel
  assert.equal(r.findings[0].count, 9);
});

test('a negative or non-finite inspected count is unusable, so it FAILs as zero', () => {
  for (const bad of [-1, -1000, NaN, Infinity, -Infinity, 'seven', null, undefined, {}]) {
    const r = runCheck('x', () => ({ inspected: bad, findings: [] }));
    assert.equal(r.inspected, 0, `inspected=${String(bad)} should clamp to 0`);
    // the dangerous one is negative: `-1 === 0` is false, so it used to sail past the vacuous
    // test and report a confident PASS over a check that inspected nothing
    assert.equal(r.status, 'FAIL', `inspected=${String(bad)} should FAIL`);
    assert.match(r.findings[0].symptom, /zero items/);
  }
  assert.equal(runCheck('x', () => ({ inspected: 2.7, findings: [] })).inspected, 2); // floored, never rounded up
});

test('a non-array findings value is contained as a finding, never thrown out of runCheck', () => {
  for (const bad of [{ severity: 'red' }, 'broken', 42]) {
    let r;
    assert.doesNotThrow(() => { r = runCheck('x', () => ({ inspected: 5, findings: bad })); },
      `findings=${JSON.stringify(bad)} escaped runCheck — one bad check would crash the whole run`);
    assert.equal(r.status, 'FAIL');
    assert.match(r.findings[0].symptom, /non-array findings value/);
  }
  // null/undefined are the ordinary "no findings" spelling, not a contract violation
  assert.equal(runCheck('x', () => ({ inspected: 5 })).status, 'PASS');
  assert.equal(runCheck('x', () => ({ inspected: 5, findings: null })).status, 'PASS');
});

test('runCheck never mutates the array the check handed it', () => {
  const own = [];
  const r = runCheck('x', () => ({ inspected: 0, findings: own }));
  assert.equal(own.length, 0, 'the vacuous-pass finding was pushed into the check\'s own array');
  assert.equal(r.findings.length, 1);
  const kept = [{ severity: 'yellow', path: 'p', symptom: 's' }];
  runCheck('x', () => ({ inspected: 0, findings: kept }));
  assert.equal(kept.length, 1, 'a memoized check array would accumulate synthetic reds across runs');
});

test('a crash symptom names the error CLASS so registry.js can key on it', () => {
  const r = runCheck('x', () => { throw new TypeError('cfg.repos.map is not a function'); });
  assert.match(r.findings[0].symptom, /^check crashed: TypeError: /);
  // a non-Error throw still produces a class-led symptom rather than "check crashed: undefined"
  const s = runCheck('x', () => { throw 'plain string'; }).findings[0].symptom;
  assert.match(s, /^check crashed: Error: plain string$/);
});
