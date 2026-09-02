import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { notify, retryAfterMs } from '../lib/notify.mjs';

test('unset URL is an explicit failure, not a silent skip', async () => {
  const r = await notify('', 'hi');
  assert.deepEqual(r, { ok: false, skipped: true });
});
test('429 then 204 succeeds via one retry', async () => {
  let calls = 0;
  const srv = http.createServer((req, res) => {
    calls++;
    if (calls === 1) { res.writeHead(429, { 'retry-after': '0' }); res.end(); }
    else { res.writeHead(204); res.end(); }
  }).listen(0);
  const r = await notify(`http://127.0.0.1:${srv.address().port}`, 'hi');
  srv.close();
  assert.equal(r.ok, true); assert.equal(calls, 2);
});

// A host that ACCEPTS the connection and then never answers. fetch has no default timeout, so this
// used to park the run forever — under launchd, a job stuck `running` holding the sentinel lock,
// which is indistinguishable from a healthy box. Local server, no network.
test('a webhook that never answers is bounded, and named as a stall', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => { seen.push(res); }).listen(0);   // never responds
  const r = await notify(`http://127.0.0.1:${srv.address().port}`, 'hi', { timeoutMs: 200 });
  for (const res of seen) res.destroy();
  srv.closeAllConnections();
  srv.close();
  assert.equal(r.ok, false);
  assert.equal(r.status, 0);
  // NAMED, so run-checks' `notify failed — status 0 (…)` line says what happened. "fetch failed"
  // sends the operator hunting a DNS or TLS fault the host never had.
  assert.match(r.error, /no response within 200ms/);
});

// The 429 back-off is a wait whose LENGTH THE SERVER CHOOSES. `Number(header) || 2` honoured it
// unconditionally: `retry-after: 100000` slept ~27 hours inside a scheduled run — an unbounded wait
// one indirection away from the unbounded fetch above. Tested as arithmetic, deliberately: proving
// a cap by sleeping through it is a test that measures the machine's clock.
test('retry-after is capped, and a nonsense header falls back rather than throwing', () => {
  assert.equal(retryAfterMs('100000'), 5000, 'a hostile retry-after must not park the run');
  assert.equal(retryAfterMs('3'), 3000);
  assert.equal(retryAfterMs('0'), 0, '"retry immediately" is a valid answer, and there is one retry');
  for (const bad of [null, undefined, '', 'Wed, 21 Oct 2026 07:28:00 GMT', 'abc', '-3', NaN]) {
    assert.equal(retryAfterMs(bad), 2000, `retry-after: ${JSON.stringify(bad)}`);
  }
});
