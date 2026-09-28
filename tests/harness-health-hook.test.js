const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const { world, runHook, beat, freshStamp, freshCoStamp, gitLines, report, appears } = require('./helpers/hook-world.js');

// The SessionStart hook's DAILY half, driven AS A CHILD PROCESS: the smoke guard, the dead-man, the
// 24h debounce and the report mirror. The weekly closeout leg is in
// harness-health-hook-closeout.test.js; the shared throwaway world is in helpers/hook-world.js.

test('the smoke guard exits before it reads, writes, gits or spawns ANYTHING', async () => {
  // This is the recursion breaker, not a speed guard: checks/hooks.js smoke-execs this very file on
  // every sentinel run, so a guard that ran even one stage would mirror the in-flight run's reports
  // and start a second sentinel from inside the first.
  const w = world(); freshCoStamp(w);
  report(w, '2030-08-13-session.md');
  beat(w, new Date(Date.now() - 9 * 24 * 3.6e6).toISOString());   // ancient: dead-man WOULD fire
  const r = runHook(w, { HARNESS_HEALTH_SMOKE: '1' });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, 'smoke ok\n', 'the guard must be silent about everything else');
  assert.equal(gitLines(w), '', 'git was invoked under smoke');
  assert.ok(!fs.existsSync(w.dst), 'the mirror ran under smoke');
  assert.ok(!fs.existsSync(w.stamp), 'the debounce stamp was written under smoke');
  assert.ok(fs.existsSync(path.join(w.pending, '2030-08-13-session.md')), 'a pending report was consumed');
  assert.equal(await appears(w.ran, 300), false, 'smoke spawned a sentinel');
});

test('dead-man: absent, unparseable and stale heartbeats all speak; a fresh one is silent', () => {
  const w = world(); freshCoStamp(w);
  freshStamp(w);                                   // isolate the alarm from the spawn
  assert.match(runHook(w).stderr, /DEAD-MAN: no heartbeat file — sentinel has never run/);

  // `NaN > 48` is FALSE, so an unreadable ts would otherwise read as a healthy sentinel forever.
  fs.writeFileSync(w.hb, '{"leg":"session"}');
  assert.match(runHook(w).stderr, /DEAD-MAN: heartbeat has no readable ts — treating as dead/);
  fs.writeFileSync(w.hb, '{"ts":"not a date"}');
  assert.match(runHook(w).stderr, /no readable ts/);

  beat(w, new Date(Date.now() - 3 * 24 * 3.6e6).toISOString());
  assert.match(runHook(w).stderr, /DEAD-MAN: last heartbeat 72h ago/);

  beat(w, new Date().toISOString());
  assert.equal(runHook(w).stderr, '', 'a fresh heartbeat must produce no alarm at all');
});

test('a corrupt debounce stamp means RUN NOW — never a silently retired sentinel', async () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  fs.writeFileSync(w.stamp, 'not-a-number');       // Number(...) ⇒ NaN ⇒ the comparison is false forever
  const r = runHook(w);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(await appears(w.ran), 'the sentinel was not spawned for a corrupt stamp');
  assert.match(fs.readFileSync(w.ran, 'utf8'), /--leg=session/);
  assert.ok(Number.isFinite(Number(fs.readFileSync(w.stamp, 'utf8'))), 'the corrupt stamp was not replaced');
});

test('a fresh stamp spawns nothing, and the dead-man still fires through the debounce', async () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date(Date.now() - 3 * 24 * 3.6e6).toISOString());
  freshStamp(w);
  const before = fs.readFileSync(w.stamp, 'utf8');
  const r = runHook(w);
  assert.match(r.stderr, /DEAD-MAN/, 'the alarm must survive the debounce — it fires 23 hours in 24');
  assert.equal(fs.readFileSync(w.stamp, 'utf8'), before, 'the stamp was rewritten inside the window');
  assert.equal(await appears(w.ran, 300), false, 'a debounced run spawned a sentinel');
});

test('an unspawnable interpreter is one stderr line and exit 0, never a stack trace', async () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  const r = runHook(w, { HH_HOOK_SHELL: path.join(w.root, 'no-such-shell') });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /session: child interpreter unavailable/);
  assert.ok(!r.stderr.includes('    at '), 'the hook whose contract is never to throw printed a stack');
  assert.ok(fs.existsSync(w.stamp), 'the stamp must still be written — a failed start is not a retry loop');
  assert.equal(await appears(w.ran, 300), false);
});

test('mirror: copy → commit → unlink, with the argv discipline both measured defects require', () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  freshStamp(w);
  report(w, '2030-08-13-session.md');
  const r = runHook(w);
  assert.equal(r.stderr, '', r.stderr);
  assert.ok(fs.existsSync(path.join(w.dst, '2030-08-13-session.md')), 'the report never reached the destination');
  assert.deepEqual(fs.readdirSync(w.pending), [], 'the pending original outlived a successful commit');
  const log = gitLines(w);
  // LOWERCASE pathspec: `git add -- Docs/…` case-adjusts to the index while `git diff --cached --
  // Docs/…` matches nothing, so the first version staged the report and committed nothing.
  assert.match(log, /add -- docs\/harness-health/);
  assert.match(log, /diff --cached --name-only -- docs\/harness-health/);
  // -m BEFORE --, pathspec LAST: an attribution PATH shim appends `-m "Co-authored-by: …"`, which lands
  // after the separator and makes git read the trailer as pathspecs. Pinning git is the fix; this
  // asserts the shape that made the breakage visible.
  assert.match(log, /commit --quiet -m Improvement: harness-health report mirror -- docs\/harness-health/);
  assert.ok(!/Docs\//.test(log), `an uppercase pathspec reached git:\n${log}`);
});

// THE UNLINK RACE. `<local-date>-<leg>.md` collides across legs, and bin/run-checks.js publishes by
// renameSync — so a sentinel run finishing while this stage is inside its (up to 9s of) git calls
// replaces a report the hook has already copied. The old code unlinked by NAME and destroyed that
// replacement unmirrored, then stepped over the gap on the next run's "nothing pending" early-out.
test('mirror: a report replaced mid-flight is left pending, never unlinked unmirrored', () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  freshStamp(w);
  const name = '2030-08-13-launchd.md';
  report(w, name);
  const pendingFile = path.join(w.pending, name);
  const first = runHook(w, { HH_TEST_RACE: pendingFile });
  assert.equal(first.stderr, '', first.stderr);
  // what this run actually copied did reach the destination and was committed…
  assert.equal(fs.readFileSync(path.join(w.dst, name), 'utf8'), `# ${name}\n`);
  // …and the newer report is STILL PENDING rather than deleted on the strength of its name
  assert.deepEqual(fs.readdirSync(w.pending), [name], 'the replacement report was unlinked unmirrored');
  assert.match(fs.readFileSync(pendingFile, 'utf8'), /replaced mid-flight/);

  // and it is not merely preserved — the very next session mirrors it, same name, new bytes
  const second = runHook(w);
  assert.equal(second.stderr, '', second.stderr);
  assert.match(fs.readFileSync(path.join(w.dst, name), 'utf8'), /replaced mid-flight/);
  assert.deepEqual(fs.readdirSync(w.pending), [], 'the settled original outlived a successful commit');
});

test('a byte-identical re-mirror commits nothing and still clears the pending original', () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  freshStamp(w);
  report(w, '2030-08-13-session.md');
  const r = runHook(w, { HH_TEST_CLEAN: '1' });          // `diff --cached` answers empty
  assert.equal(r.stderr, '', 'a no-op mirror must not look like a failure');
  assert.ok(!/commit/.test(gitLines(w)), '"nothing to commit" was invoked anyway');
  assert.deepEqual(fs.readdirSync(w.pending), [], 'a clean index means the copy is already durable');
});

test('a git failure orphans nothing: the report stays pending and the next run sweeps it up', async () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  freshStamp(w);
  report(w, '2030-08-13-session.md');
  fs.writeFileSync(w.failMark, '');                      // the first git call dies
  const first = runHook(w);
  assert.equal(first.status, 0);
  assert.match(first.stderr, /harness-health mirror skipped: /);
  assert.deepEqual(fs.readdirSync(w.pending), ['2030-08-13-session.md'],
    'the original was consumed before git was known good — this is the orphan path');

  const second = runHook(w);
  assert.equal(second.stderr, '', second.stderr);
  assert.match(gitLines(w), /commit --quiet -m Improvement/);
  assert.deepEqual(fs.readdirSync(w.pending), []);
  assert.ok(fs.existsSync(path.join(w.dst, '2030-08-13-session.md')));

  // SELF-HEALING: with nothing pending, a destination that still holds uncommitted dirt is swept
  // into the next mirror commit rather than waiting for a report that may never come.
  fs.writeFileSync(w.gitLog, '');
  fs.writeFileSync(path.join(w.dst, 'orphan-from-a-dead-run.md'), '# orphan\n');
  runHook(w);
  assert.match(gitLines(w), /add -- docs\/harness-health/, 'the unconditional add did not run');
  assert.match(gitLines(w), /commit --quiet -m Improvement/);
});

test('a fresh clone with nothing pending never invokes git at all', () => {
  const w = world(); freshCoStamp(w);
  beat(w, new Date().toISOString());
  freshStamp(w);
  assert.equal(runHook(w).stderr, '', 'an empty mirror must be silent');
  assert.equal(gitLines(w), '', '`git add` over a pathspec that matches nothing is a fatal');
});
