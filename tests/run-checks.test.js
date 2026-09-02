const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const { tmp, miniBox, run, reportFor } = require('./helpers/mini-box.js');
const { localDate } = require('../lib/report.js');

// The orchestrator's CLI CONTRACT: exit codes, the files a run writes, leg selection, config
// rejection and --promote. What the registry does ACROSS runs is a separate concern and lives in
// run-checks-registry.test.js. Everything here runs the binary as a child process — exit codes and
// written files cannot be observed by calling main() in-proc.

test('a leg with reds exits 2 and writes the report and the heartbeat', () => {
  const box = miniBox();
  const first = run(['--leg=launchd', '--no-notify'], {}, box);
  assert.equal(first.status, 2, `expected exit 2\nstdout:${first.stdout}\nstderr:${first.stderr}`);

  const beat = JSON.parse(fs.readFileSync(path.join(box.state, 'heartbeat.json'), 'utf8'));
  assert.ok(beat.red >= 1, `heartbeat should record the fixture reds: ${JSON.stringify(beat)}`);
  assert.equal(beat.leg, 'launchd');
  assert.ok(beat.inspected > 0 && Number.isInteger(beat.ms) && beat.ms >= 0, JSON.stringify(beat));
  assert.match(beat.ts, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(beat).sort(), ['inspected', 'leg', 'ms', 'red', 'ts', 'yellow']);

  const md = reportFor(box, 'launchd', localDate());
  assert.match(md, /\| check \| status \| inspected \| ms \|/);
  for (const name of ['harness-git', 'manifest', 'hooks', 'runtime', 'residue', 'fleet']) {
    assert.match(md, new RegExp(`\\| ${name} \\|`), `${name} missing from the report table`);
  }
  // Every ~/Desktop reader is off this leg. TCC does not DENY a launchd read there, it BLOCKS
  // FOREVER (measured), so these rows are the difference between a daily report and a
  // wedged job. `skills-lint` is the subtle one — it reaches ~/Desktop only through the symlinked
  // skills it deliberately follows, which is why it survived the first fix and wedged the second run.
  for (const off of ['repos', 'two-homes', 'skills-lint', 'registry-paths']) {
    assert.ok(!new RegExp(`\\| ${off} \\|`).test(md), `${off} must not run on the launchd leg — TCC cannot reach ~/Desktop`);
  }
  assert.match(md, /never-loads\.md\.staged/);
  assert.match(md, /## Dirty-exempt paths/);          // silenced is never invisible
  assert.match(md, /rules\/generated-example\.md/);
});

test('the session leg adds repos, two-homes and skills-lint; the launchd leg does not', () => {
  const box = miniBox();
  const r = run(['--leg=session', '--no-notify'], {}, box);
  assert.ok(r.status === 0 || r.status === 2, `unexpected exit ${r.status}: ${r.stderr}`);
  const beat = JSON.parse(fs.readFileSync(path.join(box.state, 'heartbeat.json'), 'utf8'));
  assert.equal(beat.leg, 'session');
  const md = reportFor(box, 'session', localDate());
  assert.match(md, /\| repos \|/);
  // Non-vacuous, not merely present: a `two-homes` row reading `FAIL | 0 |` would be the check
  // reporting that it has no pairs to compare, which is not the same as the pairs being fine.
  assert.match(md, /\| two-homes \| WARN \| 1 \|/, md);
  assert.match(md, /copy stale vs truth/);
  assert.match(md, /\| skills-lint \|/, md);
  // registry-paths rides the session roster too, and non-vacuously: its fixture declares one row at
  // an existing path, so it PASSes over 1 inspected item rather than reporting an inert 0.
  assert.match(md, /\| registry-paths \| PASS \| 1 \|/, md);
});

// The registry consequence of that roster move (and of the two-homes split) is a LIFECYCLE property
// across runs, so it lives in run-checks-registry.test.js with the other scoping invariants.

test('omitting --leg is loud about what it will not check', () => {
  const box = miniBox();
  const r = run(['--no-notify'], {}, box);
  assert.match(r.stderr, /defaulting to launchd \(repos will NOT run\)/);
  assert.equal(r.status, 2);
  // …and --promote, which legitimately carries no leg, stays quiet about it
  assert.ok(!/defaulting to launchd/.test(run(['--promote'], {}, box).stderr));
});

test('a notifier that cannot deliver exits 3 — a report nobody received outranks a red', () => {
  const box = miniBox();
  // Port 1 refuses immediately, so this costs nothing and never retries (notify only retries a 429).
  const r = run(['--leg=launchd'], { HH_WEBHOOK_URL: 'http://127.0.0.1:1/hook' }, box);
  assert.equal(r.status, 3, `stdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.match(r.stderr, /notify failed/);
  // …and the heartbeat was written FIRST, so a notifier outage never costs the run its liveness
  // record (T12's dead-man switch reads exactly this file).
  assert.ok(fs.existsSync(path.join(box.state, 'heartbeat.json')));
  // an unconfigured webhook is the same loud failure, never a silent skip
  const skipped = run(['--leg=launchd'], { HH_WEBHOOK_URL: '' }, box);
  assert.equal(skipped.status, 3);
  assert.match(skipped.stderr, /no webhook configured/);
});

test('an unusable config is exit 78 with a stderr line, never a half-run', () => {
  const box = miniBox();
  const bad = tmp('bad');
  const cases = {
    [path.join(bad, 'missing.json')]: /unusable config/,
    [(() => { const p = path.join(bad, 'truncated.json'); fs.writeFileSync(p, '{ "repos": '); return p; })()]: /unusable config/,
    [(() => { const p = path.join(bad, 'array.json'); fs.writeFileSync(p, '[]'); return p; })()]: /must be a JSON object/,
  };
  for (const [file, expected] of Object.entries(cases)) {
    const r = run(['--leg=launchd', '--no-notify'], { HH_CONFIG: file }, box);
    assert.equal(r.status, 78, `${file} should be EX_CONFIG, got ${r.status}`);
    assert.match(r.stderr, expected);
    assert.ok(!r.stderr.includes('    at '), 'a config error must not print a stack trace');
  }
  const unknownLeg = run(['--leg=weekly', '--no-notify'], {}, box);
  assert.equal(unknownLeg.status, 78);
  assert.match(unknownLeg.stderr, /unknown leg "weekly"/);
});

test('--promote is terminal, and a refusal prints its sentence with no stack', () => {
  const box = miniBox();
  const empty = path.join(box.box, 'empty-config.json');
  fs.writeFileSync(empty, JSON.stringify({ manifestRoot: path.join(box.box, 'nope'), manifestGlobs: ['gone'] }));
  const refused = run(['--promote'], { HH_CONFIG: empty }, box);
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /promote refused/);
  assert.ok(!refused.stderr.includes('    at '), 'a refusal is a designed outcome, not a crash');

  const ok = run(['--promote'], {}, box);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /promoted \d+ entries/);
  // It promoted the baseline THE CHECK READS. Passing manifest.js's built-in default here instead
  // would write a file nothing verifies against and leave the check reporting "no baseline" forever
  // — and, in this very suite, would have overwritten the repo's own committed manifest.sha256
  // (only the >50% shrink guard stopped it, which is how this seam was found).
  const cfg = JSON.parse(fs.readFileSync(box.configFile, 'utf8'));
  assert.match(ok.stdout, new RegExp(cfg.baselineFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(require('../checks/manifest.js')(cfg).findings.length, 0,
    'the promoted baseline does not satisfy the check that reads it');

  // TERMINAL: promoting must not also sweep, or the detector would refresh its own reference and
  // then grade itself against it (checks/manifest.js §FIM discipline).
  assert.ok(!fs.existsSync(path.join(box.state, 'heartbeat.json')), '--promote also ran a sweep');
});
