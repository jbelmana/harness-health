const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world, runHook, freshCoStamp } = require('./helpers/hook-world.js');
async function receipt(w) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(w.hh, 'state/session-receipt.json')));
      if (r.status !== 'running') return r;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('completion receipt missing');
}
function fixture(script) {
  const w = world(); freshCoStamp(w);
  fs.writeFileSync(path.join(w.hh, 'bin/sentinel.sh'), script);
  return w;
}
test('missing script is visible before debounce and writes no success or attempt', () => {
  const w = world(); freshCoStamp(w);
  fs.unlinkSync(path.join(w.hh, 'bin/sentinel.sh'));
  const r = runHook(w);
  assert.match(r.stdout, /session: script missing/);
  assert.equal(fs.existsSync(w.stamp), false);
  assert.equal(fs.existsSync(path.join(w.hh, 'state/session-succeeded.json')), false);
  fs.writeFileSync(w.stamp, String(Date.now()));
  assert.match(runHook(w).stdout, /session: script missing/);
});
test('failed child is recorded and visible next session despite debounce', async () => {
  const w = fixture('#!/bin/sh\nexit 42\n'); runHook(w);
  const r = await receipt(w);
  assert.equal(r.status, 'failed'); assert.equal(r.exit_code, 42);
  assert.ok(fs.existsSync(path.join(w.hh, 'state/session-attempt.json')));
  assert.equal(fs.existsSync(path.join(w.hh, 'state/session-succeeded.json')), false);
  assert.match(runHook(w).stdout, /previous run failed/);
});
test('exit zero without fresh report and heartbeat is unverified, not succeeded', async () => {
  const w = fixture('#!/bin/sh\nexit 0\n'); runHook(w);
  assert.equal((await receipt(w)).status, 'unverified');
  assert.equal(fs.existsSync(path.join(w.hh, 'state/session-succeeded.json')), false);
});
test('exit zero with fresh session report and heartbeat produces completion proof', async () => {
  const w = world(); freshCoStamp(w);
  const writer = path.join(w.root, 'write.cjs');
  fs.writeFileSync(writer, `const fs=require('node:fs');
    fs.writeFileSync(${JSON.stringify(w.hb)}, JSON.stringify({leg:'session',ts:new Date().toISOString()}));
    fs.writeFileSync(${JSON.stringify(path.join(w.pending, '2030-session.md'))}, 'completed fixture');`);
  fs.writeFileSync(path.join(w.hh, 'bin/sentinel.sh'), `#!/bin/sh\n'${process.execPath}' '${writer}'\n`);
  runHook(w); const r = await receipt(w);
  assert.equal(r.status, 'completed'); assert.equal(r.evidence.length, 2);
  assert.ok(fs.existsSync(path.join(w.hh, 'state/session-succeeded.json')));
});
test('stale running or corrupt completion receipts are visibly unavailable', () => {
  const w = world(); freshCoStamp(w);
  fs.writeFileSync(w.stamp, String(Date.now()));
  const file = path.join(w.hh, 'state/session-receipt.json');
  fs.writeFileSync(file, JSON.stringify({ status: 'running', started_ms: Date.now() - 400000 }));
  assert.match(runHook(w).stdout, /no completion receipt/);
  fs.writeFileSync(file, '{');
  assert.match(runHook(w).stdout, /completion receipt unreadable/);
});
