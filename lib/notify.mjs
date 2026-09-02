// The notifier is the LAST thing a sentinel run does, and it was the one UNBOUNDED call left in the
// pipeline. Every subprocess in this repo carries an argv array and a hard timeout for one reason:
// a sentinel that hangs is a sentinel that never reports, and it is indistinguishable from a healthy
// box. `fetch` has no default timeout — a webhook host that accepts the connection and then says
// nothing (a black-holed TCP route, a proxy holding the socket, Discord mid-incident) leaves the run
// parked forever. Under launchd that means a job stuck `running`, the lock held, and every
// subsequent leg skipped: exactly the wedge T11 measured on the TCC readdir, arriving by a different
// door. bin/sentinel.sh's watchdog is the backstop, not the fix.
//
// Two budgets, because there are two ways to wait here:
//   · the request itself — bounded by AbortSignal.timeout, per attempt.
//   · the 429 back-off  — bounded by a CAP, because `retry-after` is a number the SERVER chooses.
//     `Number(header) || 2` honoured it unconditionally, so `retry-after: 100000` slept ~27 hours
//     inside a scheduled run. Server-controlled wait with no ceiling is the same defect class as an
//     unbounded fetch, one indirection away.
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_RETRY_AFTER_MS = 5000;
const FALLBACK_RETRY_AFTER_MS = 2000;

// Exported so the cap is tested as arithmetic rather than by sleeping through it: a test that
// proves a 100000s header is capped by WAITING for the cap is a five-second test that measures the
// machine's clock, and this suite has already been bitten by that (tests/fleet.test.js).
// `0` is honoured as "retry immediately" — it is a valid answer, and there is only ever one retry.
export function retryAfterMs(raw) {
  // ABSENT is not zero. `headers.get()` returns null when the header is missing and `Number(null)`
  // is 0 — which under a bare `>= 0` test reads as the server saying "retry immediately", turning a
  // silent 429 into an instant re-fire. Caught by this file's own table test.
  if (raw === null || raw === undefined || String(raw).trim() === '') return FALLBACK_RETRY_AFTER_MS;
  const s = Number(raw);
  return Number.isFinite(s) && s >= 0 ? Math.min(s * 1000, MAX_RETRY_AFTER_MS) : FALLBACK_RETRY_AFTER_MS;
}

export async function notify(webhookUrl, content, opts) {
  if (!webhookUrl) { process.stderr.write('notify: webhook URL unset\n'); return { ok: false, skipped: true }; }
  const ms = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await fetch(webhookUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: String(content).slice(0, 1900) }),
        signal: AbortSignal.timeout(ms),
      });
    } catch (e) {
      // The abort is NAMED, not folded into the generic message. bin/run-checks.js prints
      // `notify failed — status 0 (…)` and exits 3, and "fetch failed" sends the operator hunting a
      // DNS or TLS fault when the truth is that the host simply never answered.
      const stalled = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return { ok: false, status: 0, error: stalled ? `no response within ${ms}ms` : String(e.message).split('\n')[0] };
    }
    if (res.status === 429 && attempt === 0) {
      await new Promise(r => setTimeout(r, retryAfterMs(res.headers.get('retry-after'))));
      continue;
    }
    return { ok: res.ok, status: res.status };
  }
  return { ok: false, status: 429 };
}
