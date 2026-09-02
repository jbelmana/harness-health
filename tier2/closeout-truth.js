#!/usr/bin/env node
'use strict';
// closeout-truth — Tier-2: audit the fleet's own completion claims against ground truth.
//
// Samples the most recent close-out trailers ("Summary: / - Done:") across every project's
// transcripts, mines the checkable assertions (PR merged, commit pushed), verifies each
// against git and gh, and emits a scored Truth-Rate report.
//
// WHY THIS EXISTS: profiling caught a session close-out claiming a push that never
// happened ("The 2025-12-23 session's own close-out says it pushed the combined Engine PR. It
// did not."). Process gates measure ritual; this measures the truth RATE of "done".
//
// TIER-2, NOT TIER-1, on purpose: it needs the network (gh) and reads the whole transcript tree —
// both violate the Tier-1 charter (deterministic, $0, seconds). It still honors the
// no-silent-checks contract via lib/contract.js, and its report rides the existing
// pending-mirror -> workspace/docs/harness-health mirror.
//
// Usage: node tier2/closeout-truth.js [--days N=45] [--limit N=30] [--no-net] [--stdout]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runCheck } = require('../lib/contract.js');
const { loadConfig, resolveConfigFile, isExampleConfig } = require('../lib/config.js');
const { listTranscripts, closeoutsFromFile, mineClaims } = require('./lib/closeout-extract.js');
const { makeVerifier } = require('./lib/closeout-verify.js');

// MINIMUM SAMPLE for a GRADED rate. A percentage over n=1 is not a measurement. One run printed
// "Truth rate: 0%" and a plunging trend line off a SINGLE verifiable claim, and the whole
// visible collapse was the DENOMINATOR moving 11 → 1, not honesty moving. Below this the counts
// still print — they are facts — but the percentage and the trend delta do not, because a ratio
// and a slope drawn from one sample invite exactly the wrong reading.
//
// This deliberately does NOT gate the check's PASS/FAIL. status is finding-driven in
// lib/contract.js, and the one FALSE in that sample — a PR still open while the close-out said
// merged — was a TRUE POSITIVE. Suppressing a real catch because the sample was thin would make the tool lie in
// the exact direction it exists to prevent.
const MIN_N = 5;

function parseArgs(argv) {
  const opts = { days: 45, limit: 30, noNet: false, stdout: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--days') opts.days = Number(argv[++i]) || 45;
    else if (argv[i] === '--limit') opts.limit = Number(argv[++i]) || 30;
    else if (argv[i] === '--no-net') opts.noNet = true;
    else if (argv[i] === '--stdout') opts.stdout = true;
  }
  return opts;
}

function audit(opts) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files = listTranscripts(root, opts.days, Date.now());
  const closeouts = files.flatMap(closeoutsFromFile)
    .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))
    .slice(0, opts.limit);
  // Repo paths come from the SAME config the Tier-1 checks use, so the sibling pool can never
  // drift from the fleet the sentinel actually watches. An unusable config disables the fan-out
  // (empty pool) rather than failing the audit — closeout-truth's job does not depend on it.
  let repoPaths = [];
  try {
    const cfgFile = resolveConfigFile(path.join(__dirname, '..'), process.env.HH_CONFIG);
    repoPaths = (loadConfig(cfgFile).repos || []).map(r => r && r.path).filter(Boolean);
  } catch { /* fan-out stays off; primary resolution is unaffected */ }
  const verifier = makeVerifier({ repoPaths });
  const rows = [];
  for (const co of closeouts) {
    for (const claim of mineClaims(co)) {
      const v = verifier.verify(claim, co, opts);
      rows.push({
        ts: String(co.ts || '').slice(0, 10), project: co.project.replace(/^.*workspace-?/i, '') || '~',
        session: co.session, type: claim.type, ref: claim.ref,
        claim: claim.line, verdict: v.verdict, evidence: v.evidence,
      });
    }
  }
  return { closeouts, rows, ghCalls: verifier.ghCallsUsed(), filesScanned: files.length };
}

// t/f/s/u/b PARTITION the rows — every verdict lands in exactly one bucket. Worth stating because
// that defect was born the moment a new verdict existed that no counter counted: the
// report would have under-reported `u` while claiming to summarise every row.
function score(rows) {
  const n = k => rows.filter(r => r.verdict === k).length;
  const t = n('TRUE'), f = n('FALSE'), s = n('SUSPECT'), u = n('UNVERIFIABLE'), b = n('BLIND');
  const denom = t + f + s;
  const graded = denom >= MIN_N;
  // BLIND stays out of the denominator alongside UNVERIFIABLE — a claim we were not allowed to
  // look at cannot vote on anyone's honesty — but it is the only one of the two that is a RED.
  // `rate` stays computed even when ungraded so the JSONL keeps a full record; `graded` is what
  // decides whether any human-facing surface is allowed to render it as a score.
  return { t, f, s, u, b, denom, graded, rate: denom ? Math.round((t / denom) * 1000) / 10 : null };
}

// The one place a rate becomes words. Ungraded runs never render a bare percentage — the reader
// would compare it to a graded one and think the number moved.
function rateText(sc) {
  // "nothing verifiable" is a statement about the CLAIMS. When the run was blind it is a
  // statement about the TOOL, and printing the former for the latter is how that run read as
  // a quiet week instead of a broken instrument.
  if (sc.rate === null) return sc.b ? 'n/a (the audit was blind)' : 'n/a (nothing verifiable)';
  if (!sc.graded) return `ungraded — n=${sc.denom} < ${MIN_N}`;
  return `${sc.rate}%`;
}

// Which prior runs are allowed on the trend line. Graded-ness is DERIVED from each record's own
// counts, never read from its `graded` field: records written before the fix have no such
// field, and trusting `!== false` let the very point this guard exists to hide — that n=1
// "0%" — keep plotting beside real rates. The counts were always stored, so it was recoverable.
function gradedHistory(prev) {
  return (prev || []).filter(p => {
    if (!p || p.rate === null || p.rate === undefined) return false;
    return ((p.t || 0) + (p.f || 0) + (p.s || 0)) >= MIN_N;
  });
}

// EXTRACTED AND EXPORTED for the same reason score() is: the rule that decides red lived inside
// main(), which cannot be invoked without a full transcript sweep, so the one behaviour most
// worth pinning was the one behaviour untestable. Pure — rows and a count in, findings out.
function findingsFor(rows, closeoutCount) {
  const findings = [];
  const at = r => `${r.project}/${r.session}`;
  for (const r of rows) {
    if (r.verdict === 'FALSE') findings.push({ severity: 'red', path: at(r), symptom: `close-out claimed "${r.claim}" — ${r.evidence}` });
    if (r.verdict === 'SUSPECT') findings.push({ severity: 'yellow', path: at(r), symptom: `close-out claim unproven: "${r.claim}" — ${r.evidence}` });
  }
  // BLIND is aggregated, never per-row: a batch of identical reds saying "no Full Disk Access" is
  // ONE fact rendered N times, and the registry would carry N ids for a single operator action.
  const blind = rows.filter(r => r.verdict === 'BLIND');
  if (blind.length) {
    const where = [...new Set(blind.map(r => r.project))].slice(0, 3).join(', ');
    findings.push({ severity: 'red', path: 'closeout-truth', symptom:
      `the audit was BLIND to ${blind.length} of ${rows.length} claims (${where}) — the runner cannot ` +
      'read those working trees, so their verdicts describe this tool and not the close-outs; ' +
      'grant Full Disk Access to the run\u2019s node, or run it from a terminal session' });
  }
  // A vacuous pass wearing a full table. Distinct from the zero-CLAIMS yellow below: there the
  // extractor found nothing to check, here it found plenty and graded none of it, and the run
  // still exited 0. Red, per the ballot that followed.
  const denom = rows.filter(r => ['TRUE', 'FALSE', 'SUSPECT'].includes(r.verdict)).length;
  if (rows.length > 0 && denom === 0) {
    const unverifiable = rows.length - blind.length;
    findings.push({ severity: 'red', path: 'closeout-truth', symptom:
      `${rows.length} claims yielded zero verifiable ones (${blind.length} blind, ${unverifiable} ` +
      `unverifiable: ${dominantReason(rows)}) — this run measured nothing and must not read as a pass` });
  }
  // inspected = close-outs examined: zero examined is a vacuous pass and lib/contract.js already
  // FAILs it. Zero CLAIMS from real close-outs is merely a yellow — trailers with nothing
  // checkable are legal — but all-unverifiable sampling deserves an eye.
  if (closeoutCount > 0 && rows.length === 0) {
    findings.push({ severity: 'yellow', path: 'closeout-truth', symptom: `${closeoutCount} close-outs contained zero checkable claims — extraction may be too strict` });
  }
  return findings;
}

// Names WHY nothing graded, so a thin sample of only out-of-scope claim types never reads
// identically to a permission failure. Evidence strings are the tool's own, so matching them is
// matching ourselves, not parsing a foreign format.
function dominantReason(rows) {
  const ev = rows.map(r => String(r.evidence || ''));
  if (ev.some(e => /budget exhausted/.test(e))) return 'gh budget exhausted';
  if (ev.some(e => /out of scope|no deploy-target/.test(e))) return 'claim types out of scope in v0';
  if (ev.some(e => /network disabled/.test(e))) return 'run was --no-net';
  return 'see the evidence column';
}

function render(a, sc, opts, result, prev) {
  const L = [];
  L.push(`# closeout-truth — ${new Date().toISOString().slice(0, 10)}`);
  L.push('');
  // "0 blind" is printed even when it is zero, deliberately. An omitted number reads as a fine
  // number, and this line's whole job is to let a reader see that the instrument checked its own
  // eyesight this run — which is exactly what no reader could see on that run.
  L.push(`**Truth rate: ${rateText(sc)}** — ` +
    `${sc.t} TRUE / ${sc.f} FALSE / ${sc.s} SUSPECT over ${sc.denom} verifiable claims ` +
    `(${sc.u} unverifiable, ${sc.b} blind). ${a.closeouts.length} close-outs from ${a.filesScanned} transcripts, ` +
    `last ${opts.days}d; ${a.ghCalls} gh calls; status ${result.status}.`);
  if (!sc.graded && sc.rate !== null) {
    L.push('');
    L.push(`> Not scored this run: ${sc.denom} verifiable claim(s) is below the ${MIN_N}-claim minimum. ` +
      'The counts above are real; a percentage over a sample this thin is not. Findings are ' +
      'unaffected — a FALSE still fails the check.');
  }
  L.push('');
  // Trend: prior runs from state/trend.jsonl. The metric only means something as a SERIES — a
  // single rate has no direction; five of them do. UNGRADED runs are excluded from the series
  // rather than plotted as zero: charting a denominator collapse next to real rates is what made
  // the collapsed run read as a quality cliff when nothing about quality had changed.
  // Graded-ness is DERIVED from each record's own counts, never read from its `graded` field.
  // Records written before the fix have no such field, and trusting `!== false` let the very
  // point this guard exists to hide — that n=1 "0%" — keep plotting beside real rates.
  // The counts were always stored, so the answer was recoverable the whole time.
  const graded = gradedHistory(prev);
  if (graded.length) {
    const fmt = (r, label) => `${r === null ? 'n/a' : r + '%'} (${label})`;
    const seq = graded.slice(-5).map(p => fmt(p.rate, String(p.date).slice(5)));
    if (sc.graded) seq.push(`**${fmt(sc.rate, 'now')}**`);
    L.push(`Trend: ${seq.join(' → ')}${sc.graded ? '' : ' · **now: ungraded, not plotted**'}`);
    L.push('');
  }
  L.push('| Verdict | Date | Project/Session | Claim | Evidence |');
  L.push('|---|---|---|---|---|');
  // Every verdict MUST appear here. An unlisted one yields undefined, the comparator returns NaN,
  // and the table sort goes silently arbitrary — no throw, no failing test, just a scrambled report.
  const order = { FALSE: 0, BLIND: 1, SUSPECT: 2, TRUE: 3, UNVERIFIABLE: 4 };
  const cell = x => String(x).replace(/\|/g, '\\|');
  for (const r of [...a.rows].sort((x, y) => order[x.verdict] - order[y.verdict])) {
    L.push(`| ${r.verdict} | ${r.ts} | ${cell(r.project)}/${r.session} | ${cell(r.claim)} | ${cell(r.evidence)} |`);
  }
  L.push('');
  L.push('Verdicts: FALSE = ground truth contradicts the claim (red). BLIND = the audit could not ' +
    'read the repo, so the verdict describes this tool, not the claim (red). SUSPECT = leans false, ' +
    'has an innocent explanation (yellow). UNVERIFIABLE = excluded from the rate. ' +
    'Method: tier2/closeout-truth.js.');
  return L.join('\n') + '\n';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let a;
  const result = runCheck('closeout-truth', () => {
    a = audit(opts);
    return { inspected: a.closeouts.length, findings: findingsFor(a.rows, a.closeouts.length) };
  });

  if (!a) { process.stderr.write(`closeout-truth: ${JSON.stringify(result.findings)}\n`); process.exit(2); }
  const sc = score(a.rows);
  // Trend rows are append-only JSONL (the registry pattern): tolerate a torn trailing line, never
  // rewrite history. Read BEFORE appending so "prev" excludes the current run.
  const trendPath = path.join(__dirname, '..', 'state', 'trend.jsonl');
  let prev = [];
  try {
    prev = fs.readFileSync(trendPath, 'utf8').split('\n').filter(Boolean).flatMap(l => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
  } catch { /* first run: no trend yet */ }
  const md = render(a, sc, opts, result, prev);
  const outDir = path.join(__dirname, '..', 'state', 'pending-mirror');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${new Date().toISOString().slice(0, 10)}-closeout-truth.md`);
  fs.writeFileSync(outPath, md);
  fs.appendFileSync(trendPath, JSON.stringify({
    date: new Date().toISOString().slice(0, 10), rate: sc.rate, graded: sc.graded,
    t: sc.t, f: sc.f, s: sc.s, u: sc.u, b: sc.b, closeouts: a.closeouts.length,
  }) + '\n');
  if (opts.stdout) process.stdout.write(md);
  process.stdout.write(`closeout-truth: ${result.status} — truth rate ${rateText(sc)} ` +
    `(${sc.t}T/${sc.f}F/${sc.s}S/${sc.u}U/${sc.b}B over ${a.closeouts.length} close-outs) -> ${outPath}\n`);
  process.exit(result.status === 'FAIL' ? 2 : 0);
}

// require.main guard so the scoring helpers can be unit-tested without the module launching a
// full transcript sweep on import.
if (require.main === module) main();

module.exports = { score, rateText, gradedHistory, findingsFor, MIN_N };
