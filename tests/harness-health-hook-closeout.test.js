const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const { world, runHook, beat, freshStamp, freshCoStamp, appears } = require('./helpers/hook-world.js');

// The SessionStart hook's WEEKLY half: the closeout-truth leg. Split from the daily suite so each
// file stays readable, and because the property under test here is CADENCE SEPARATION — the two
// legs debounce on INDEPENDENT stamps, and a shared stamp would silently retire one of them.
// closeout-truth was moved OFF launchd and onto this leg because a launchd job holds no Full Disk
// Access grant: every repo under a protected root read as absent, and the run filed its whole batch
// as blind while still exiting PASS. A session inherits the operator's TCC context and needs no
// grant. What must not regress is the CADENCE SEPARATION — the sentinel is daily and this is
// weekly, and a shared stamp would silently retire one of them.
test('the weekly closeout leg fires on a fresh box, alongside the daily sentinel', async () => {
  const w = world();
  beat(w, new Date().toISOString());
  runHook(w);
  assert.ok(await appears(w.coRan), 'closeout-truth was never spawned');
  assert.ok(await appears(w.ran), 'the sentinel leg stopped firing');
});

test('the two legs debounce INDEPENDENTLY — a daily stamp must not hold back the weekly run', async () => {
  const w = world();
  beat(w, new Date().toISOString());
  freshStamp(w);                                   // sentinel ran an hour ago...
  runHook(w);
  assert.ok(await appears(w.coRan), 'a fresh 24h stamp suppressed the 7d leg');
  assert.equal(await appears(w.ran, 300), false, 'the debounced sentinel ran anyway');
});

test('...and the weekly stamp must not hold back the daily one', async () => {
  const w = world();
  beat(w, new Date().toISOString());
  freshCoStamp(w);                                 // closeout ran on Monday...
  runHook(w);
  assert.ok(await appears(w.ran), 'a fresh 7d stamp suppressed the daily sentinel');
  assert.equal(await appears(w.coRan, 300), false, 'the debounced closeout leg ran anyway');
});

test('a corrupt closeout stamp means RUN NOW — never a silently retired weekly leg', async () => {
  const w = world();
  beat(w, new Date().toISOString());
  fs.writeFileSync(w.coStamp, 'not-a-number');
  runHook(w);
  assert.ok(await appears(w.coRan), 'NaN - Date.now() is never > the window, so it would never run again');
});

test('an unspawnable shell costs the closeout leg one stderr line, not a stack trace', async () => {
  const w = world();
  beat(w, new Date().toISOString());
  const r = runHook(w, { HH_HOOK_SHELL: path.join(w.root, 'no-such-shell') });
  assert.equal(r.status, 0, 'the hook contract is exit 0, always');
  assert.match(r.stderr, /closeout: child interpreter unavailable/);
});
