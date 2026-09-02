'use strict';
// The no-silent-checks contract: a check that inspected nothing cannot pass —
// four real incidents of checkers lying green (spec §disciplines #1).
//
// SHAPE PIN — runCheck returns EXACTLY five keys: {check, status, inspected, findings, ms}.
// The orchestrator renders and aggregates on that shape, so a sixth key would be silently
// dropped there. Extra data belongs on the FINDING as a non-hashed field (the runtime.js
// `pinCount` pattern), never on the result object. tests/contract.test.js pins this.
//
// CRASH CONTAINMENT is this function's whole job: one check blowing up must cost that check,
// not the run. Anything that could throw is therefore inside the try or defensive.
const { performance } = require('node:perf_hooks');

function runCheck(check, fn) {
  // performance.now(), never Date.now(): Date.now() is wall-clock and steps with NTP and DST,
  // so a duration measured across a correction can come out NEGATIVE. `ms` lands in the report
  // table and in heartbeat.json, and a negative duration there reads as a broken sentinel.
  const started = performance.now();
  let out;
  try { out = fn(); } catch (e) {
    return finish(check, 0, [syn(check, `check crashed: ${label(e)}`)], started);
  }
  const inspected = countOf(out && out.inspected);
  // findings MUST be an array. A check returning an object (or a string, or a single finding
  // unwrapped) previously threw on `.some` INSIDE finish() — outside the try — turning one
  // malformed check into a crashed orchestrator. Contained and named instead.
  const raw = out && out.findings;
  const findings = Array.isArray(raw)
    // COPY, never the caller's array: push()ing the vacuous-pass finding onto it mutated the
    // check's own state. residue.js and repos.js both build their arrays incrementally and a
    // module-level or memoized array would silently accumulate synthetic reds across runs.
    ? raw.slice()
    : (raw === undefined || raw === null)
      ? []
      : [syn(check, `check returned a non-array findings value (${typeof raw}) — contract violation`)];
  if (inspected === 0) findings.push(syn(check, 'check inspected zero items — vacuous pass forbidden'));
  return finish(check, inspected, findings, started);
}

// Negative, NaN and Infinity all mean "this check miscounted", and a NEGATIVE count is the
// dangerous one: it sails past the `=== 0` vacuous-pass test carrying a number that means
// nothing, so a check that inspected nothing reports a confident PASS. All of them clamp to 0,
// which the vacuous-pass branch then FAILs — the honest reading of an unusable count.
function countOf(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function finish(check, inspected, findings, started) {
  const status = inspected === 0 || findings.some(f => f && f.severity === 'red') ? 'FAIL'
    : findings.length ? 'WARN' : 'PASS';
  // Rounded at the boundary: performance.now() is a float, and an unrounded 3.1400000001 in the
  // report table and heartbeat.json is noise in every diff of both.
  return { check, status, inspected, findings, ms: Math.round(performance.now() - started) };
}

function syn(check, symptom) { return { severity: 'red', path: check, symptom }; }

// The error CLASS leads, then the message: `check crashed: TypeError: x is not a function`.
// lib/registry.js hashes a normalized form that KEEPS the class and DROPS the message, so a
// crashing check has one stable id even though its message carries a tmpdir path, an errno or a
// line number that moves every run. Without the class the normalized symptom would be the same
// six words for every crash in every check — different failures collapsing into one identity.
function label(e) {
  const name = (e && e.name) || 'Error';
  const msg = firstLine(e);
  return msg && msg !== name ? `${name}: ${msg}` : name;
}
function firstLine(e) { return String((e && e.message) || e).split('\n')[0]; }

module.exports = { runCheck };
