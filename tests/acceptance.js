#!/usr/bin/env node
'use strict';
// The acceptance run. Sweeps the REAL box with the REAL config, then grades the result against
// fixtures/ground-truth-example.md — the rot this harness was measured to be carrying before any
// of this existed. Two numbers matter: OPEN rediscovery (≥90%) and RESOLVED false positives (0).
//
// Deliberately NOT a node:test file, and deliberately not matched by `npm test`'s glob: it mutates
// the operator's live registry, takes seconds of real git I/O, and its verdict is a scorecard a
// human reads, not a green tick. `node tests/acceptance.js` runs it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadConfig, resolveConfigFile, isExampleConfig } = require('../lib/config.js');
const registry = require('../lib/registry.js');
const { short, localDate } = require('../lib/report.js');

const ROOT = path.join(__dirname, '..');
const FIXTURE = path.join(ROOT, 'fixtures', 'ground-truth-example.md');
// RECURRING: rot that legitimately fluctuates with a live, actively-used box —
// unpushed commits come and go with every push; the harness repo is dirty during normal work.
// A single run cannot pass/fail on its presence, so like TIER2/KNOWN-GAP it is counted in NEITHER
// rediscovery nor false-positives. The check stays LIVE (a crash still fails via the vacuous-check
// and 11-count assertions); RECURRING only drops the meaningless "must-find-it-this-run" grade.
const DISPOSITIONS = new Set(['OPEN', 'RESOLVED', 'TIER2', 'KNOWN-GAP', 'RECURRING']);
const TARGET_REDISCOVERY = 90;
const fails = [];
function fail(msg) { fails.push(msg); }

// ── fixture ────────────────────────────────────────────────────────────────────────────────────
// Any pipe-delimited row whose 3rd cell is a known disposition. Prose, headers and the explanatory
// tables above the data all fall out on that test, so the fixture stays a document a human reads.
function parseFixture(file) {
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(s => s.trim());
    if (cells.length < 3 || !DISPOSITIONS.has(cells[2])) continue;
    rows.push({ substring: cells[0], check: cells[1], disposition: cells[2], note: cells[3] || '' });
  }
  return rows;
}

// ── the sweep ──────────────────────────────────────────────────────────────────────────────────
// Exit 2 (reds present) is the EXPECTED outcome on this box — a box with catalogued rot that exits 0
// would mean the checks went blind. 78 (config) and 1 (crash) are real failures.
function runSweep() {
  const started = new Date();
  let code = 0;
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'bin', 'run-checks.js'), '--leg=session', '--no-notify'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (e) { code = e.status === undefined ? 1 : e.status; }
  if (code !== 0 && code !== 2) fail(`sweep exited ${code} — expected 0 or 2 (reds)`);
  const stateDir = process.env.HH_STATE || path.join(ROOT, 'state');
  const file = path.join(stateDir, 'pending-mirror', `${localDate(started)}-session.md`);
  if (!fs.existsSync(file)) {
    // The installed SessionStart hook copies pending-mirror/ into workspace, commits, and UNLINKS.
    // A session starting mid-run can therefore take this file out from under the grader.
    throw new Error(`report ${file} is gone — the SessionStart mirror almost certainly claimed it mid-run. Re-run; do not grade a partial sweep.`);
  }
  return { code, report: fs.readFileSync(file, 'utf8'), file, stateDir };
}

// ── report parsing ─────────────────────────────────────────────────────────────────────────────
// Findings are read ONLY from the severity sections. `## State changes since the last run` renders
// NEW/CLEARED lines in the same bullet shape, and a CLEARED line is the report saying a finding is
// GONE — counting one as a rediscovery would invert the meaning of the whole scorecard.
const FINDING_RE = /^- (?:\*\*(.+?)\*\* )?`(.+?)` — ([\s\S]*)$/;
const SECTION_RE = /^## (Red|Yellow|Unclassified severity) \(/;
function parseFindings(text) {
  const out = [];
  let inSection = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) { inSection = SECTION_RE.test(line); continue; }
    if (!inSection) continue;
    const m = FINDING_RE.exec(line);
    if (m) out.push({ check: m[1] || '', path: m[2], symptom: m[3], haystack: `${m[2]} — ${m[3]}`.toLowerCase() });
  }
  return out;
}
// `| check | status | inspected | ms |` — the header row fails the integer test and drops out.
function parseTable(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const c = line.split('|').slice(1, -1).map(s => s.trim());
    if (c.length !== 4 || !/^\d+$/.test(c[2])) continue;
    rows.push({ check: c[0], status: c[1], inspected: Number(c[2]) });
  }
  return rows;
}

function matches(row, findings) {
  const needle = row.substring.toLowerCase();
  return findings.filter(f => (row.check === '*' || f.check === row.check) && f.haystack.includes(needle));
}

// ── carries ────────────────────────────────────────────────────────────────────────────────────
// Assertions that ride along with the acceptance run because they need a real sweep's output or a
// synthetic input the unit suite has no reason to build.
function carryReposInspected(table, config) {
  const row = table.find(r => r.check === 'repos');
  const want = 3 * config.repos.length;                 // dirty + upstream + worktree, per repo
  const ok = !!row && row.inspected === want;
  if (!ok) fail(`repos inspected ${row ? row.inspected : 'absent'} ≠ 3 × ${config.repos.length} repos = ${want}`);
  return { name: `repos.inspected === 3 × ${config.repos.length}`, ok, detail: row ? String(row.inspected) : 'no repos row' };
}
// A stored row with no `check` can never be scoped by lib/registry.js §SCOPE, so it is resolvable by
// EVERY leg — the cross-leg false-clear storm the scoping exists to prevent, one row at a time.
function carryRegistryChecks(stateDir) {
  const rows = [...registry.load(path.join(stateDir, 'registry.jsonl')).values()];
  const bad = rows.filter(r => r.state === 'open' && r.check === undefined);
  const ok = bad.length === 0;
  if (!ok) fail(`${bad.length} open registry rows carry no check — unscopeable, clearable by any leg`);
  return { name: 'registry: 0 check-less open rows', ok, detail: `${rows.length} rows` };
}
// The 1200-of-1536 budget class has no live example on this box (longest real description is 757
// chars), so the only way to prove the threshold fires is to build one. A throwaway skillsRoot, not
// a stub of the check: `skillsRoot` is a real config seam and this exercises the real walk.
function carryBudgetClass() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-accept-'));
  try {
    const dir = path.join(root, 'fat-skill');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      `---\nname: fat-skill\ndescription: "${'x'.repeat(700)}"\nwhen_to_use: "${'y'.repeat(700)}"\n---\n# fat\n`);
    const r = require('../checks/skills-lint.js')({ skillsRoot: root });
    const hit = r.findings.find(f => f.symptom.includes('description_listing_budget_risk'));
    const ok = r.inspected === 1 && !!hit && hit.symptom.includes('1536');
    if (!ok) fail(`budget-class fixture did not raise description_listing_budget_risk (inspected ${r.inspected}, ${r.findings.length} findings)`);
    return { name: 'skills-lint budget class (1200/1536)', ok, detail: hit ? hit.symptom.slice(0, 46) : 'no finding' };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
// Owned + running (a real PID) + non-zero last status. The live fleet's reds are all `-` PIDs, so
// the "still loaded, still failing" shape is only reachable through a fixture.
function carryFleetRow() {
  const { parseLaunchctl } = require('../checks/fleet.js');
  const text = ['PID\tStatus\tLabel', '4242\t1\tcom.example.acceptance-fixture', '-\t0\tcom.apple.quiet'].join('\n');
  const r = parseLaunchctl(text);
  const hit = r.findings.find(f => f.path === 'com.example.acceptance-fixture' && f.severity === 'red');
  const ok = r.rows.length === 2 && !!hit;
  if (!ok) fail('fleet fixture: an owned, running, non-zero-status job did not raise a red');
  return { name: 'fleet owned+running+nonzero row', ok, detail: hit ? hit.symptom.slice(0, 46) : 'no finding' };
}
// The registry after the run should describe the same world the report does. A drift here means a
// finding's identity moved (a reworded symptom, a re-rooted path) and stale rows are sitting open
// forever — which would silently inflate rediscovery if the grader trusted the registry instead.
// `extras` (lib/report.js) renders non-hashed side-channel fields as a trailing ` (k=v, k=v)`. It
// must be stripped to recover the hashed symptom — but ONLY when it is actually extras-shaped:
// residue's `.bak` and `example-personal` symptoms both END in a legitimate parenthetical, and a
// blanket `\([^)]*\)$` strip amputated those into two permanent phantom mismatches.
const EXTRAS_RE = / \(\w+=[^,)]*(?:, \w+=[^,)]*)*\)$/;
function carryRegistryMatchesReport(stateDir, findings) {
  const open = [...registry.load(path.join(stateDir, 'registry.jsonl')).values()]
    .filter(r => r.state === 'open').map(r => `${short(r.path)} — ${r.symptom}`);
  const live = new Set(findings.map(f => `${f.path} — ${f.symptom.replace(EXTRAS_RE, '')}`));
  const orphans = open.filter(k => !live.has(k));
  const ok = orphans.length === 0;
  if (!ok) fail(`${orphans.length} open registry rows have no matching finding in this run's report — e.g. ${orphans[0]}`);
  return { name: 'registry open set === report findings', ok, detail: `${open.length} open / ${live.size} live` };
}

// ── scorecard ──────────────────────────────────────────────────────────────────────────────────
function pad(s, n) { return String(s).padEnd(n); }
function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i]).length)));
  const line = cells => `| ${cells.map((c, i) => pad(c, widths[i])).join(' | ')} |`;
  return [line(headers), `|${widths.map(w => '-'.repeat(w + 2)).join('|')}|`, ...rows.map(line)].join('\n');
}

function main() {
  // The acceptance run grades a REAL box against a real fixture. Run against the shipped example
  // it would grade a machine that does not exist and print a scorecard about it — refuse instead.
  const configFile = resolveConfigFile(ROOT, process.env.HH_CONFIG);
  if (isExampleConfig(configFile)) {
    fail('no config.json — the acceptance run grades a real box, and the shipped example describes none. cp config.example.json config.json first.');
  }
  const config = loadConfig(configFile);
  const rows = parseFixture(FIXTURE);
  if (!rows.length) throw new Error(`${FIXTURE} parsed to zero rows — the grader has no baseline`);
  const { code, report, file, stateDir } = runSweep();
  const findings = parseFindings(report);
  const tableRows = parseTable(report);
  if (!findings.length) fail('the report contains no findings at all — a green run on a box with catalogued rot means the checks went blind');

  const open = rows.filter(r => r.disposition === 'OPEN');
  const found = open.filter(r => matches(r, findings).length > 0);
  const misses = open.filter(r => !found.includes(r));
  const resolved = rows.filter(r => r.disposition === 'RESOLVED');
  const falsePositives = resolved.map(r => ({ row: r, hits: matches(r, findings) })).filter(x => x.hits.length);
  const pct = open.length ? (found.length / open.length) * 100 : 0;
  const vacuous = tableRows.filter(r => r.inspected === 0);

  if (pct < TARGET_REDISCOVERY) fail(`OPEN rediscovery ${pct.toFixed(1)}% < ${TARGET_REDISCOVERY}%`);
  if (falsePositives.length) fail(`${falsePositives.length} RESOLVED rows matched a live finding`);
  if (vacuous.length) fail(`${vacuous.length} vacuous checks: ${vacuous.map(v => v.check).join(', ')}`);
  // Bump this in lockstep with LEGS.session in bin/run-checks.js — the count is asserted so a check
  // silently dropped from the roster fails here loudly. This constant had already gone stale at 9
  // when `aliases` landed on the launchd leg (session→10) and was never updated because
  // acceptance.js is excluded from `npm test`; registry-paths later brings the true count to 11.
  if (tableRows.length !== 11) fail(`session leg reported ${tableRows.length} checks, expected 11`);

  const carries = [
    carryReposInspected(tableRows, config),
    carryRegistryChecks(stateDir),
    carryRegistryMatchesReport(stateDir, findings),
    carryBudgetClass(),
    carryFleetRow(),
  ];

  const counts = {};
  for (const r of rows) counts[r.disposition] = (counts[r.disposition] || 0) + 1;
  const out = ['', '═══ harness-health Tier-1 acceptance scorecard ═══', '',
    `fixture ${path.relative(ROOT, FIXTURE)} · ${rows.length} rows · sweep exit ${code} · report ${path.relative(ROOT, file)}`, '',
    table(['metric', 'result', 'target'], [
      ['OPEN rediscovered', `${found.length}/${open.length} (${pct.toFixed(1)}%)`, `≥${TARGET_REDISCOVERY}%`],
      ['RESOLVED false positives', String(falsePositives.length), '0'],
      ['vacuous checks (inspected 0)', `${vacuous.length}/${tableRows.length}`, '0'],
      ['TIER2 rows (out of scope)', String(counts.TIER2 || 0), 'documented'],
      ['KNOWN-GAP rows (unwatched)', String(counts['KNOWN-GAP'] || 0), 'documented'],
      ['RECURRING rows (fluctuating, watched)', String(counts.RECURRING || 0), 'documented'],
      ['live findings in report', String(findings.length), '—'],
    ]), '',
    table(['carry', 'ok', 'detail'], carries.map(c => [c.name, c.ok ? 'PASS' : 'FAIL', c.detail])), ''];
  if (misses.length) {
    out.push('OPEN misses — each needs a check fixed or the item proven gone (never a fixture edit):');
    for (const m of misses) out.push(`  ✗ [${m.check}] ${m.substring}`);
    out.push('');
  }
  for (const fp of falsePositives) {
    out.push(`RESOLVED row "${fp.row.substring}" matched ${fp.hits.length} live finding(s):`);
    for (const h of fp.hits) out.push(`  ! ${h.check} ${h.haystack.slice(0, 110)}`);
    out.push('');
  }
  out.push(fails.length ? `VERDICT: FAIL — ${fails.length} problem(s)` : 'VERDICT: PASS', '');
  for (const f of fails) out.push(`  · ${f}`);
  process.stdout.write(out.join('\n') + '\n');
  process.exitCode = fails.length ? 1 : 0;
}

main();
