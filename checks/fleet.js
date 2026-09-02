'use strict';
// Scheduled-job fleet: the jobs that are supposed to run when nobody is watching, and the logs
// they are supposed to write. The founding measurement: a handful of this box's scheduled jobs had
// been sitting at a nonzero last-exit status for weeks with no symptom anywhere — a job that dies
// on its first line and a job that works look identical from the outside.
//
// Only the OPERATOR'S OWN labels are policed, and which those are is config, never a literal here:
// `ownedLaunchdPrefixes` names them. Vendor daemons are the large majority of `launchctl list` and
// most sit at a negative status by design; reporting them would bury the few actionable rows under
// noise nobody can act on, and a notifier that cries wolf is a notifier that gets muted.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const LAUNCHCTL_TIMEOUT = 10000;
const MAX_FINDINGS = 40;
// Ownership is a PREFIX test, anchored at the start of the label and required to end on the
// separating dot: `com.acme.` must not adopt `com.acmecorp.thing` from some vendor who happened to
// pick a longer reverse-DNS name. Config supplies the prefixes; a non-string row is ignored here and
// reported as a config defect by the caller, never silently treated as "matches everything".
function ownsLabel(prefixes, label) {
  return prefixes.some(p => label.startsWith(p));
}

// Normalize the configured prefixes. A prefix is stored with its trailing dot so the startsWith
// above cannot half-match; `com.acme` and `com.acme.` are the same declaration.
function normalizePrefixes(raw, findings) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    findings.push({ severity: 'red', path: PROBE, symptom: 'ownedLaunchdPrefixes is not an array — config defect, no launchd label is policed' });
    return [];
  }
  const out = [];
  for (const p of raw) {
    if (typeof p !== 'string' || !p.trim()) {
      findings.push({ severity: 'red', path: PROBE, symptom: 'ownedLaunchdPrefixes contains a non-string entry — config defect, that entry policies nothing' });
      continue;
    }
    const v = p.trim();
    out.push(v.endsWith('.') ? v : `${v}.`);
  }
  return out;
}
// `-` (never run, no status yet) and any other non-integer must not become Number('') === 0 or
// parseInt('-9x') === -9. Only a whole integer is a last-exit status.
const INTEGER = /^-?\d+$/;
const MS_PER_HOUR = 3600 * 1000;
const PROBE = 'launchctl list';

// launchd reports a signal death as a NEGATIVE status. Calling that "exit code -9" sends the
// operator hunting for an exit path that returns -9; nothing does. It was killed.
function describe(label, code) {
  return code < 0
    ? `launchd job ${label} last terminated by signal ${-code} — a scheduled job dying where nobody looks`
    : `launchd job ${label} last exited ${code} — a scheduled job failing where nobody looks`;
}

// The sentinel polices its own launchd job, and run-checks.js EXITS 2 BY DESIGN when reds were
// found and notified (EXIT.red) — so every red day, this check re-reported the reporter as "a
// scheduled job failing where nobody looks". A duplicate alarm for reds already itemized in the
// same report is how a notifier trains its operator to skim. `expectedExits` maps a label to the
// integer codes that are that job DOING its job; anything not listed stays policed. Malformed
// entries are LOUD and exempt nothing (launchctlTimeoutMs's config-defect precedent): a typo here
// must never silently un-police a failing job.
function normalizeExpected(raw, findings) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    findings.push({ severity: 'red', path: PROBE, symptom: 'expectedExits is not a label→codes object — config defect, no exit codes are exempted' });
    return {};
  }
  const out = {};
  for (const [label, codes] of Object.entries(raw)) {
    if (!Array.isArray(codes) || codes.length === 0 || !codes.every(c => Number.isInteger(c))) {
      findings.push({ severity: 'red', path: label, symptom: 'expectedExits codes must be a non-empty array of integers — config defect, this label is not exempted' });
      continue;
    }
    out[label] = new Set(codes);
  }
  return out;
}

// `path` on these findings is the LABEL, not a filesystem path: the label is the job's identity and
// the thing `launchctl` takes back. Synthesizing `~/Library/LaunchAgents/<label>.plist` would look
// tidier and be a guess — jobs live in several domains, and a fabricated path in a finding points
// the operator at a file that may not exist (the wrong-fix class).
function parseLaunchctl(text, expected, prefixes) {
  const exempt = expected || {};
  const owns = Array.isArray(prefixes) ? prefixes : [];
  const rows = [];
  const raised = [];
  let owned = 0;
  for (const line of String(text || '').split('\n')) {
    const fields = line.split('\t');
    // Exactly three fields: blank lines, a wrapped/garbled line, and any future column change all
    // fall out here rather than being half-parsed into a confident wrong answer.
    if (fields.length !== 3) continue;
    const [pid, status, label] = fields.map(s => s.trim());
    // Header skipped by CONTENT, not by index: this parser is also fed fixtures and pipes where
    // "the first line" is not a reliable identity.
    if (status === 'Status' && label === 'Label') continue;
    if (!label) continue;
    rows.push({ pid, status, label });
    if (!ownsLabel(owns, label)) continue;
    owned++;
    if (!INTEGER.test(status)) continue;
    const code = Number(status);
    if (code !== 0 && !(exempt[label] && exempt[label].has(code))) {
      raised.push({ severity: 'red', path: label, symptom: describe(label, code) });
    }
  }
  const findings = raised.slice(0, MAX_FINDINGS);
  if (raised.length > MAX_FINDINGS) {
    findings.push({ severity: 'red', path: PROBE, symptom: `${raised.length} failing operator-owned launchd jobs total (list truncated, not dropped)` });
  }
  // The silent-green guard, in its two flavours — separated because they need DIFFERENT operator
  // actions and a single message would send half the readers to the wrong one.
  //
  //  · No prefixes configured at all: the check is switched off and cannot ever speak. That is a
  //    config defect, and a config defect that presents as PASS is precisely the failure this repo
  //    exists to catch. RED.
  //  · Prefixes configured, nothing matched: every agent got unloaded (a bootout that never came
  //    back, a botched install), or the prefixes are stale. Without this the check reports PASS over
  //    hundreds of healthy vendor rows — inspected is high, findings are zero, the fleet is simply
  //    gone. YELLOW, not red: unloading jobs can be deliberate, and red is a whole-check FAIL by
  //    contract (lib/contract.js).
  if (rows.length && owns.length === 0) {
    findings.push({ severity: 'red', path: PROBE, symptom: 'no ownedLaunchdPrefixes configured — the fleet probe policed nothing this run; set it in config.json (see config.example.json)' });
  } else if (rows.length && owned === 0) {
    findings.push({ severity: 'yellow', path: PROBE, symptom: `no launchd label matched ownedLaunchdPrefixes (${owns.join(', ')}) — the fleet probe matched nothing` });
  }
  return { rows, findings };
}

// Liveness by artifact. A job can be loaded, exit 0, and still not be doing its work — the log it
// is supposed to append to is the only evidence that it ran. Rows are `{file, maxAgeHours}`.
// Returns a bare array (the caller already knows the row count for `inspected`); parseLaunchctl
// returns `{rows, findings}` because only it can count what it parsed.
function logFreshness(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const file = row && row.file;
    // A malformed row is a config defect, and config defects are LOUD here: a row nobody can read
    // is a job nobody is watching, which is indistinguishable from a healthy one (repos.js's
    // "repo row has no path" precedent).
    if (!file || typeof file !== 'string') {
      out.push({ severity: 'red', path: String(file), symptom: 'heartbeat row has no file path — config defect, this job is watched by nothing' });
      continue;
    }
    const max = Number(row.maxAgeHours);
    if (!Number.isFinite(max) || max <= 0) {
      out.push({ severity: 'red', path: file, symptom: 'heartbeat row has no usable maxAgeHours — config defect, staleness cannot be judged' });
      continue;
    }
    let stat;
    try { stat = fs.statSync(file); } catch {
      out.push({ severity: 'red', path: file, symptom: 'heartbeat log missing — the job that writes it has never run, or the configured path is wrong' });
      continue;
    }
    const age = (Date.now() - stat.mtimeMs) / MS_PER_HOUR;
    // The age rides in the symptom as specified. Note for the orchestrator: the registry keys
    // finding identity on `path|symptom`, so a stale beat mints a new id as its age ticks over each
    // hour — same churn as repos.js's "N unpushed commits", accepted for the same reason (the
    // number is the actionable part), but it means a long-dead beat re-announces rather than
    // sitting quiet in the registry.
    if (age > max) {
      out.push({ severity: 'red', path: file, symptom: `heartbeat stale: ${Math.round(age)}h (max ${max}h) — the job that writes it has stopped running` });
    }
  }
  return out;
}

// code==='ETIMEDOUT' is the only reliable timeout marker, so it is tested FIRST (hooks.js, repos.js
// both took a fix commit for getting this backwards).
function timedOut(e) { return !!(e && (e.code === 'ETIMEDOUT' || e.killed)); }
function firstLine(e) {
  const lines = String((e && e.stderr) || (e && e.message) || e).split('\n').map(s => s.trim()).filter(Boolean);
  return lines[0] || 'unknown failure';
}
// A timeout is evidence about the MACHINE, not about the fleet — yellow, "unknown this run".
// An outright failure is red: unlike repos.js, where one bad repo leaves the other nine measured,
// a failed `launchctl list` blinds the whole probe, and an unverifiable surface that reports green
// is the exact defect this repo exists to catch (residue.js's unreadable-skills-root rule).
function probeFailure(e, ms) {
  return timedOut(e)
    ? { severity: 'yellow', path: PROBE, symptom: `launchctl list timed out after ${ms}ms — fleet state unknown this run` }
    : { severity: 'red', path: PROBE, symptom: `launchctl list failed — the entire scheduled-job fleet is unverifiable (${firstLine(e)})` };
}

// Synchronous by contract: runCheck() reads out.inspected directly (lib/contract.js).
// LC_ALL=C so a locale can never reshape the columns this parser splits on (repos.js discipline);
// argv array + hard timeout + SIGKILL so a wedged launchd cannot hang the sentinel forever.
function check(config) {
  const cfg = config || {};
  const findings = [];
  let inspected = 0;
  let text;
  // Binary and budget are config-overridable so the suite can exercise the failure paths in
  // milliseconds instead of ten seconds (hooks.js's `cfg.syntaxTimeoutMs` idiom). Both default to
  // the real probe, so nothing changes for the shipped config.
  const bin = cfg.launchctlBin || 'launchctl';
  // A config typo is not a fleet failure. `"10s"`, `"abc"` and `{}` are all TRUTHY, so `||` waved
  // them straight through to execFileSync, which threw — and the catch below reported that as
  // "launchctl list failed — the entire scheduled-job fleet is unverifiable": a red that blames
  // launchd, at 3am, for a defect in a JSON file. Named for what it is (logFreshness's loud
  // config-defect precedent) and the probe still runs on the shipped budget, because a bad timeout
  // is no reason to stop measuring the fleet. Gated on `!== undefined` so an omitted key — the
  // shipped config — is the silent default it has always been.
  let timeout = LAUNCHCTL_TIMEOUT;
  if (cfg.launchctlTimeoutMs !== undefined) {
    const ms = Number(cfg.launchctlTimeoutMs);
    if (Number.isFinite(ms) && ms > 0) timeout = ms;
    else {
      findings.push({
        severity: 'red', path: PROBE,
        symptom: 'launchctlTimeoutMs is not a positive finite number — config defect, the probe budget falls back to the default',
      });
    }
  }
  try {
    text = execFileSync(bin, ['list'], {
      encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (e) {
    // The probe itself counts as one inspected item. Without this, a timeout — which is DESIGNED
    // yellow, "state unknown this run" — leaves inspected at 0 under the shipped `heartbeats: []`,
    // and lib/contract.js appends a synthetic red for a vacuous pass: the check silently escalates
    // its own non-failing condition into a FAIL plus a notifier fire, and a hard failure reports
    // two reds for one defect. repos.js:209 keeps the identical construct alive the same way.
    inspected += 1;
    findings.push(probeFailure(e, timeout));
  }
  if (text !== undefined) {
    const parsed = parseLaunchctl(text, normalizeExpected(cfg.expectedExits, findings),
      normalizePrefixes(cfg.ownedLaunchdPrefixes, findings));
    // Every row IS inspected — each one is tested for ownership — so counting all of them is the
    // honest number, even though only the owned ones can raise a finding.
    inspected += parsed.rows.length;
    findings.push(...parsed.findings);
  }
  // Heartbeat rows are config-bounded (a handful), so this list cannot flood and is not capped.
  const beats = Array.isArray(cfg.heartbeats) ? cfg.heartbeats : [];
  inspected += beats.length;
  findings.push(...logFreshness(beats));
  return { inspected, findings };
}

module.exports = check;
module.exports.check = check;
module.exports.parseLaunchctl = parseLaunchctl;
module.exports.normalizeExpected = normalizeExpected;
module.exports.logFreshness = logFreshness;
module.exports.timedOut = timedOut;
module.exports.normalizePrefixes = normalizePrefixes;
module.exports.ownsLabel = ownsLabel;
