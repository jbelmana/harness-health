'use strict';
// Append-only JSONL finding registry (a stable-id, append-only registry pattern). One row per STATE CHANGE, so a
// defect that is still there tomorrow is silent tomorrow and the notifier only speaks when the
// world actually moved.
//
// ID vs FID — NEVER MIX THEM.
//   `fid(f)`  DERIVES an identity hash from a finding's identity fields (path + normalized symptom).
//   `f.id`    is an identity a row ALREADY carries.
// diff() reads `f.id || fid(f)` so a caller MAY pre-key a finding, but nothing may re-hash a row
// that already has an id (that mints a second identity for one defect and re-announces it forever),
// and nothing may compare a bare fid against a stored row's other fields. One finding, one id.
const fs = require('node:fs'); const crypto = require('node:crypto');

// A crash symptom carries the thrown message, and thrown messages carry VOLATILE TAILS: tmpdir
// paths, errnos, ports, line numbers. Hashing that mints a new id on every run — the crashing check
// re-announces itself as a fresh defect forever and writes a false `resolved` line for the previous
// wording. Identity is therefore the crash CLASS; the full message survives untouched in the stored
// row, which is where the operator reads it. contract.js writes `check crashed: <Class>: <message>`.
const CRASH_RE = /^(check crashed: [^:]+):[\s\S]*$/;
function normalizeSymptom(symptom) {
  return String(symptom === null || symptom === undefined ? '' : symptom).replace(CRASH_RE, '$1');
}
function fid(f) {
  return crypto.createHash('sha256')
    .update(`${f.path}|${normalizeSymptom(f.symptom)}`).digest('hex').slice(0, 16);
}
function warn(message) { process.stderr.write(`registry: ${message}\n`); }

// A TORN TRAILING LINE is tolerated; corruption anywhere else is not.
// appendFileSync is not atomic, so a power cut, a SIGKILL or a full disk mid-append leaves the LAST
// line half-written. Throwing on it would make the registry permanently unreadable, and an
// unreadable registry means every open finding re-appears as new on every subsequent run — the
// notifier storm this whole file exists to prevent, triggered by one lost partial write.
// A bad line in the MIDDLE is a different animal: nothing in the append path can produce one, so it
// is real data loss and still throws, loudly, where somebody will look at it.
function load(file, onWarn) {
  const m = new Map();
  if (!fs.existsSync(file)) return m;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let last = -1;
  for (let i = lines.length - 1; i >= 0 && last < 0; i--) if (lines[i].trim()) last = i;
  for (let i = 0; i <= last; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch (e) {
      if (i !== last) throw e;
      (onWarn || warn)(`skipping torn trailing line ${i + 1} of ${file} — ${String(e.message).split('\n')[0]}`);
      continue;
    }
    m.set(r.id, r); // later lines win
  }
  return m;
}
// diff(file, findings, ts, { scope, onWarn })
//
// SCOPE — "resolved" must mean A CHECK LOOKED AND DID NOT FIND IT, never "a check that did not run
// on this leg". One registry file is shared by every leg, and the launchd leg deliberately skips
// `repos` (no TCC grant for ~/Desktop), so an unscoped diff cleared all 13 repos findings on every
// launchd run and the next session run re-announced them: 26 notifier lines per alternation, on the
// unpushed-work findings that matter most. Measured on the real box before this guard existed —
// three alternating runs grew the registry 28 → 41 → 54 rows with nothing about the world changing.
// `scope` is the list of check names that ran; omitting it resolves everything, which is what a
// single-check caller wants and what every test in registry.test.js relies on.
function diff(file, findings, ts, opts) {
  const { scope, onWarn } = opts || {};
  const seen = load(file, onWarn);
  const current = new Map(findings.map(f => [f.id || fid(f), { ...f, id: f.id || fid(f) }]));
  const appeared = [...current.values()].filter(f => !seen.has(f.id) || seen.get(f.id).state === 'resolved');
  const ran = scope ? new Set(scope) : null;
  // A stored row with NO `check` predates the field (or came from a caller that never set one) and
  // stays resolvable — otherwise an existing registry would strand rows that nothing can ever clear.
  const inScope = r => !ran || r.check === undefined || ran.has(r.check);
  // `resolved` rows are the STORED rows, verbatim: each still carries `state:'open'` and the `ts` of
  // the run where the finding FIRST APPEARED — not the run that cleared it. A caller formatting a
  // resolved line must never label `r.ts` "resolved at"; the clearing timestamp is the `ts` argument
  // of THIS call, which is what gets appended to the log below.
  const resolved = [...seen.values()].filter(r => r.state === 'open' && inScope(r) && !current.has(r.id));
  // `check` is persisted so a LATER run can tell whether the probe that raised this row ran at all.
  // It is not part of identity — fid() hashes `path|symptom` only — and JSON.stringify drops it
  // when undefined, so a caller that sets no check writes exactly the row it always did.
  const lines = appeared.map(f => JSON.stringify({ id: f.id, state: 'open', ts, severity: f.severity, path: f.path, symptom: f.symptom, check: f.check }))
    .concat(resolved.map(r => JSON.stringify({ id: r.id, state: 'resolved', ts })));
  if (lines.length) fs.appendFileSync(file, lines.join('\n') + '\n');
  return { appeared, resolved };
}
module.exports = { fid, load, diff, normalizeSymptom };
