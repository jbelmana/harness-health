'use strict';
// Rendering, split out of bin/run-checks.js: the orchestrator decides WHAT ran, this decides how a
// human reads it at 9am. Separated so the exact markdown can be asserted without running a sweep,
// and so neither file fights the 200-LOC rule.
const os = require('node:os');
const path = require('node:path');

const SEVERITIES = ['red', 'yellow'];
const TOP_CHANGES = 5;
// Keys every finding carries by contract. ANYTHING ELSE is a check's non-hashed side channel —
// harness-git's `ahead`/`ghostCount`/`dirtyCount`, repos' `count`/`registered`/`disk`/`priority`,
// runtime's `pinCount`. Those fields exist because the NUMBER was deliberately kept out of the
// hashed symptom (lib/registry.js keys identity on `path|symptom`), which means the report is the
// only place the operator can still see it. Rendered generically, so a check adding a new
// non-hashed field gets it displayed without touching this file.
const BASE_KEYS = new Set(['severity', 'path', 'symptom', 'id', 'check', 'state', 'ts']);

// `~` instead of /Users/<name>: every path in this report starts with the home dir, and the notifier
// has a 1900-char budget that repeated home prefixes eat for nothing.
function short(p) {
  const home = os.homedir();
  const s = String(p === undefined || p === null ? '' : p);
  return s === home ? '~' : s.startsWith(home + path.sep) ? `~${s.slice(home.length)}` : s;
}

// LOCAL calendar date, never `ts.slice(0,10)`. The heartbeat's `ts` is UTC (machine-readable, and
// unambiguous across a DST change), but this date NAMES THE DAILY REPORT a human opens and appears
// in the notifier line that points at it. Measured: a session-leg run at 18:09 PDT has a UTC date of
// TOMORROW, so the evening run and the next morning's launchd run would write two files named for
// the same day while the day the operator actually lived through has none.
function localDate(d) {
  const t = d || new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}

function extras(f) {
  const parts = Object.keys(f)
    .filter(k => !BASE_KEYS.has(k) && f[k] !== undefined && f[k] !== null)
    .map(k => `${k}=${f[k]}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function tally(results) {
  const count = sev => results.reduce((n, r) => n + r.findings.filter(f => f && f.severity === sev).length, 0);
  return {
    red: count('red'),
    yellow: count('yellow'),
    inspected: results.reduce((n, r) => n + r.inspected, 0),
    ms: results.reduce((n, r) => n + r.ms, 0),
  };
}

function findingLine(f) {
  const where = f.check ? `**${f.check}** ` : '';
  return `- ${where}\`${short(f.path)}\` — ${f.symptom}${extras(f)}`;
}

// The daily status report. One table, then findings grouped by severity, then what CHANGED since
// the last run — which is the only section that is new information rather than a standing state.
function renderReport(ctx) {
  const { leg, ts, results, config, appeared, resolved } = ctx;
  const t = tally(results);
  const out = [
    `# harness-health — ${leg} leg`, '',
    `Run \`${ts}\` · **${t.red}R / ${t.yellow}Y** over **${t.inspected}** inspected items in ${t.ms}ms`, '',
    '| check | status | inspected | ms |', '|---|---|---|---|',
  ];
  for (const r of results) out.push(`| ${r.check} | ${r.status} | ${r.inspected} | ${r.ms} |`);

  const all = results.flatMap(r => r.findings.map(f => ({ ...f, check: f.check || r.check })));
  for (const sev of SEVERITIES) {
    const rows = all.filter(f => f.severity === sev);
    if (!rows.length) continue;
    out.push('', `## ${sev === 'red' ? 'Red' : 'Yellow'} (${rows.length})`, '');
    for (const f of rows) out.push(findingLine(f));
  }
  // A severity this repo does not define is still rendered rather than dropped: a finding the
  // report silently swallows is the same silent-green failure the checks are built to prevent.
  const other = all.filter(f => !SEVERITIES.includes(f.severity));
  if (other.length) {
    out.push('', `## Unclassified severity (${other.length})`, '');
    for (const f of other) out.push(`- ${f.severity}: ${findingLine(f).slice(2)}`);
  }
  if (!all.length) out.push('', 'No findings. Every check inspected something and found nothing wrong.');

  out.push('', '## State changes since the last run', '');
  if (!appeared.length && !resolved.length) out.push('_none — same world as the previous run._');
  for (const f of appeared) out.push(`- **NEW** ${findingLine(f).slice(2)}`);
  // `r.ts` on a resolved row is when the finding FIRST APPEARED (lib/registry.js), never when it
  // cleared — so it is deliberately not rendered here as a date.
  for (const r of resolved) out.push(`- **CLEARED** \`${short(r.path)}\` — ${r.symptom}`);

  const exempt = (config && config.dirtyExempt) || [];
  if (exempt.length) {
    // harness-git suppresses these SILENTLY (they are derived files, permanently dirty, and
    // reporting them is a permanent WARN). Silenced must never mean invisible, so the exemption
    // list is stated here every single run, whether or not any of them was dirty.
    out.push('', '## Dirty-exempt paths (declared derived, silenced by config)', '');
    for (const p of exempt) out.push(`- \`${p}\``);
  }
  return out.join('\n') + '\n';
}

// One line every run — silence is indistinguishable from a dead sentinel, so the notifier speaks
// even when everything is green. State changes are appended ONLY when there are any: they are the
// part a human has to act on, and repeating a standing red nightly is how a channel gets muted.
function notifyLines(ctx) {
  const { leg, date, red, yellow, inspected, appeared, resolved } = ctx;
  const head = `HH ${leg} ${date}: ${red}R/${yellow}Y over ${inspected} items`;
  const changes = [
    ...appeared.map(f => `+ ${String(f.severity).toUpperCase()} ${short(f.path)} — ${f.symptom}`),
    ...resolved.map(r => `- CLEARED ${short(r.path)} — ${r.symptom}`),
  ];
  if (!changes.length) return [head];
  const top = changes.slice(0, TOP_CHANGES);
  if (changes.length > TOP_CHANGES) {
    top.push(`…and ${changes.length - TOP_CHANGES} more state changes — full report in state/pending-mirror/`);
  }
  return [head, ...top];
}

module.exports = { renderReport, notifyLines, tally, short, extras, localDate, TOP_CHANGES };
