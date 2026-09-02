const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const check = require('../checks/fleet.js');
const { runCheck } = require('../lib/contract.js');
const { parseLaunchctl, logFreshness } = check;

// The prefixes an operator would configure. Ownership is config now (`ownedLaunchdPrefixes`), so
// every parse in this file states which labels it is claiming rather than inheriting a literal.
const P = ['com.jason.', 'com.example.'];

// A stand-in `launchctl` so the failure paths are exercised in milliseconds, not ten seconds.
function fakeLaunchctl(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-bin-'));
  const bin = path.join(dir, 'launchctl');
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

// Real `launchctl list` shape, measured on this machine: a tab-separated header line then
// PID/Status/Label, where PID is `-` when the job is not running.
const LIVE = [
  'PID\tStatus\tLabel',
  '-\t78\tcom.example.recheck',
  '-\t1\tcom.example.nightly-build',
  '-\t1\tcom.example.snapshot',
  '1234\t0\tcom.example.metrics',
  '-\t0\tcom.example.mirror-sync',
  '66829\t-9\tcom.apple.progressd',
  '99\t1\tcom.apple.somethingelse',
].join('\n') + '\n';

function agedFile(hoursAgo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-fleet-'));
  const f = path.join(dir, 'beat.log');
  fs.writeFileSync(f, 'x');
  const when = new Date(Date.now() - hoursAgo * 3600 * 1000);
  fs.utimesSync(f, when, when);
  return f;
}

test('an operator-owned job with a nonzero exit is red, naming the label and the code', () => {
  const { rows, findings } = parseLaunchctl(LIVE, {}, P);
  assert.equal(rows.length, 7); // every data row is inspected — the header is not a row
  assert.equal(findings.length, 3, JSON.stringify(findings, null, 1));
  const foot = findings.find(f => f.path === 'com.example.recheck');
  assert.equal(foot.severity, 'red');
  assert.match(foot.symptom, /com\.example\.recheck/);
  assert.match(foot.symptom, /\b78\b/);
  assert.ok(findings.every(f => f.severity === 'red'));
  // exit 0 is healthy and other people's labels are not ours to police — a check that flags
  // 208 Apple daemons at -9 is a check the operator mutes on day one
  assert.ok(!findings.some(f => /apple|metrics|mirror-sync/.test(f.path)));
});

test('a negative status is a signal death, not exit code -9', () => {
  const { findings } = parseLaunchctl('PID\tStatus\tLabel\n-\t-9\tcom.example.killed\n', {}, P);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'red');
  assert.match(findings[0].symptom, /signal 9/);
});

test('header, blanks, malformed lines and non-numeric statuses never fabricate a finding', () => {
  const text = 'PID\tStatus\tLabel\n\ngarbage-with-no-tabs\n-\t-\tcom.example.never-run\n-\tX\tcom.example.weird\n-\t0\tcom.example.ok\n';
  const { rows, findings } = parseLaunchctl(text, {}, P);
  assert.equal(rows.length, 3); // the two malformed/blank lines are not rows; the three 3-field ones are
  assert.deepEqual(findings.filter(f => f.severity === 'red'), []);
});

test('zero owned labels is yellow — an unloaded fleet must not report green over 500 Apple rows', () => {
  const { rows, findings } = parseLaunchctl('PID\tStatus\tLabel\n1\t0\tcom.apple.a\n2\t-9\tcom.apple.b\n', {}, P);
  assert.equal(rows.length, 2);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'yellow');
  assert.match(findings[0].symptom, /matched nothing/);
});

test('a mass fleet failure is capped at 40 findings and the true total is still reported', () => {
  const lines = ['PID\tStatus\tLabel'];
  for (let i = 0; i < 45; i++) lines.push(`-\t1\tcom.example.job-${i}`);
  const { findings } = parseLaunchctl(lines.join("\n"), {}, P);
  assert.equal(findings.length, 41);
  const total = findings.find(f => /truncated, not dropped/.test(f.symptom));
  assert.equal(total.severity, 'red');
  assert.match(total.symptom, /^45 /);
});

// run-checks.js exits 2 BY DESIGN when reds were found and notified — the fleet check flagging
// its own sentinel's exit 2 as "a scheduled job failing where nobody looks" double-reported every
// red day. Listed codes are that job doing its job; everything unlisted stays policed.
test('an expected exit is silent; unlisted codes and unlisted labels stay policed', () => {
  const expected = { 'com.jason.harness-health': new Set([2]) };
  const text = [
    'PID\tStatus\tLabel',
    '-\t2\tcom.jason.harness-health',
    '-\t3\tcom.example.harness-health-other',
    '-\t2\tcom.example.unlisted',
  ].join('\n') + '\n';
  const { findings } = parseLaunchctl(text, expected, P);
  assert.ok(!findings.some(f => f.path === 'com.jason.harness-health'),
    `the listed exit still reported: ${JSON.stringify(findings)}`);
  // the same CODE from an unlisted label is still a failure — exemption is per label, not per code
  assert.ok(findings.some(f => f.path === 'com.example.unlisted' && /exited 2/.test(f.symptom)));
  assert.ok(findings.some(f => f.path === 'com.example.harness-health-other'));
});

test('an unlisted code from a listed label is still a failure — exit 3 is notify-failed, not red-found', () => {
  const expected = { 'com.jason.harness-health': new Set([2]) };
  const { findings } = parseLaunchctl('PID\tStatus\tLabel\n-\t3\tcom.jason.harness-health\n', expected, P);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'red');
  assert.match(findings[0].symptom, /exited 3/);
});

test('a malformed expectedExits is a loud config defect that exempts nothing', () => {
  const { normalizeExpected } = check;
  // non-object forms: loud, and the returned map is empty so every exit stays policed
  for (const bad of ['x', 42, [], null]) {
    const findings = [];
    assert.deepEqual(normalizeExpected(bad, findings), {});
    assert.equal(findings.length, 1, `${JSON.stringify(bad)} raised ${findings.length} findings`);
    assert.equal(findings[0].severity, 'red');
    assert.match(findings[0].symptom, /expectedExits/);
  }
  // a bad codes list poisons only ITS label — the well-formed sibling still exempts
  const findings = [];
  const out = normalizeExpected(
    { 'com.example.typo': [2, 'x'], 'com.example.empty': [], 'com.example.ok': [2] }, findings);
  assert.deepEqual(Object.keys(out), ['com.example.ok']);
  assert.equal(findings.length, 2);
  assert.ok(findings.every(f => f.severity === 'red' && /config defect/.test(f.symptom)));
  // omitted entirely — the shipped-config default — is silent
  const none = [];
  assert.deepEqual(normalizeExpected(undefined, none), {});
  assert.deepEqual(none, []);
});

test('check() threads expectedExits through to the probe', () => {
  const bin = fakeLaunchctl('printf -- "PID\\tStatus\\tLabel\\n-\\t2\\tcom.jason.harness-health\\n"');
  const clean = runCheck('fleet', () => check({
    launchctlBin: bin, heartbeats: [], ownedLaunchdPrefixes: P,
    expectedExits: { 'com.jason.harness-health': [2] },
  }));
  assert.equal(clean.status, 'PASS', JSON.stringify(clean.findings, null, 1));
  // and WITHOUT the exemption the same probe is the red it always was
  const dirty = runCheck('fleet', () => check({ launchctlBin: bin, heartbeats: [], ownedLaunchdPrefixes: P }));
  assert.equal(dirty.status, 'FAIL');
  assert.ok(dirty.findings.some(f => f.path === 'com.jason.harness-health'));
});

test('a heartbeat log missing, stale and fresh are three distinct outcomes', () => {
  const gone = logFreshness([{ file: '/no/such/heartbeat.log', maxAgeHours: 192 }]);
  assert.equal(gone.length, 1);
  assert.equal(gone[0].severity, 'red');
  assert.match(gone[0].symptom, /^heartbeat log missing/);

  const stale = logFreshness([{ file: agedFile(200), maxAgeHours: 192 }]);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].severity, 'red');
  assert.match(stale[0].symptom, /^heartbeat stale: 200h \(max 192h\)/);

  assert.deepEqual(logFreshness([{ file: agedFile(38), maxAgeHours: 192 }]), []);
});

test('a heartbeat row missing its file or its budget is a config defect, not silence', () => {
  const noFile = logFreshness([{ maxAgeHours: 192 }]);
  assert.equal(noFile.length, 1);
  assert.equal(noFile[0].severity, 'red');
  assert.match(noFile[0].symptom, /config defect/);
  const noMax = logFreshness([{ file: agedFile(1) }]);
  assert.equal(noMax.length, 1);
  assert.equal(noMax[0].severity, 'red');
  assert.match(noMax[0].symptom, /maxAgeHours/);
});

// The probe must count itself. With the SHIPPED config (`heartbeats: []`) a probe failure would
// otherwise leave inspected at 0, and lib/contract.js appends a synthetic red for a vacuous pass —
// turning a deliberately-yellow "unknown this run" into a FAIL, and one hard failure into two reds.
test('a launchctl timeout stays a WARN — the contract must not escalate a designed yellow', () => {
  const started = Date.now();
  const r = runCheck('fleet', () => check({ launchctlBin: fakeLaunchctl('sleep 5'), launchctlTimeoutMs: 300, heartbeats: [] }));
  assert.ok(Date.now() - started < 4000, 'the timeout budget did not bound the probe');
  assert.equal(r.inspected, 1);
  assert.equal(r.status, 'WARN');
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(r.findings[0].severity, 'yellow');
  assert.match(r.findings[0].symptom, /timed out after 300ms/);
});

test('a launchctl that cannot run is ONE red, not a red plus a synthetic vacuous-pass red', () => {
  const r = runCheck('fleet', () => check({ launchctlBin: fakeLaunchctl('exit 127'), heartbeats: [] }));
  assert.equal(r.inspected, 1);
  assert.equal(r.status, 'FAIL');
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(r.findings[0].severity, 'red');
  assert.match(r.findings[0].symptom, /unverifiable/);
});

test('a launchctlTimeoutMs typo is a config defect, not a dead fleet', () => {
  // `"10s"` and `"abc"` are TRUTHY, so `||` waved them into execFileSync as a bad timeout, which
  // threw — and the catch reported "the entire scheduled-job fleet is unverifiable". A red blaming
  // launchd, at 3am, for a typo in a JSON file: the wrong-fix class this repo keeps naming.
  for (const bad of ['10s', 'abc', 0, -1, NaN, {}]) {
    const r = runCheck('fleet', () => check({ launchctlBin: fakeLaunchctl('echo "PID\tStatus\tLabel"; echo "-\t0\tcom.example.ok"'), launchctlTimeoutMs: bad, heartbeats: [], ownedLaunchdPrefixes: P }));
    const cfg = r.findings.find(f => /launchctlTimeoutMs/.test(f.symptom));
    assert.ok(cfg, `${JSON.stringify(bad)} produced no config-defect finding: ${JSON.stringify(r.findings)}`);
    assert.equal(cfg.severity, 'red');
    assert.ok(!r.findings.some(f => /unverifiable/.test(f.symptom)),
      `${JSON.stringify(bad)} was reported as a launchd failure`);
    assert.ok(r.inspected >= 1, 'the probe still ran on the default budget');
  }
  // a VALID override stays silent — this guard must not fire on a well-formed number.
  //
  // The budget is GENEROUS on purpose. This assertion is about the VALIDATOR, not about the clock:
  // it must produce no findings at all, and `launchctlTimeoutMs: 300` made that a race — spawning
  // /bin/sh for the stub launchctl exceeded 300ms on a loaded box and the deepEqual failed on a
  // legitimate `timed out after 300ms` yellow. Measured: the suite's own gate went red for a
  // machine-load reason, which is precisely the flake class this repo exists to eliminate. Weakening
  // the assertion to "no config-defect finding" would instead let a REAL timeout pass unnoticed, so
  // the budget moves and the assertion stays absolute. Line 115 keeps 300ms deliberately: there the
  // stub sleeps 5s, so the margin runs in the safe direction.
  const ok = runCheck('fleet', () => check({ launchctlBin: fakeLaunchctl('echo "PID\tStatus\tLabel"; echo "-\t0\tcom.example.ok"'), launchctlTimeoutMs: 5000, heartbeats: [], ownedLaunchdPrefixes: P }));
  assert.deepEqual(ok.findings, []);
});

test('check() probes the real fleet and counts every row plus every heartbeat', () => {
  const fresh = agedFile(1);
  const withBeat = check({ heartbeats: [{ file: fresh, maxAgeHours: 192 }] });
  // NOT compared against a second check({}) call: the live row count moves between runs as system
  // jobs load and unload (536→538 observed minutes apart), so a cross-call equality would flake in
  // the sentinel's own suite — the exact defect class this repo exists to prevent. Row counting is
  // proven deterministically by the parseLaunchctl tests above.
  assert.ok(withBeat.inspected > 1, 'launchctl returned no rows');
  for (const f of withBeat.findings) {
    assert.ok(['red', 'yellow'].includes(f.severity));
    assert.ok(typeof f.path === 'string' && f.path.length > 0);
    assert.ok(typeof f.symptom === 'string' && f.symptom.length > 10);
  }
  assert.ok(!withBeat.findings.some(f => f.path === fresh)); // the fresh beat is silent
});
