#!/usr/bin/env node
'use strict';
// token-spend — Tier-2: monthly token and cost telemetry over every Claude Code transcript.
//
// Answers the question no dashboard on this box answers: what did the fleet cost, per model, per
// month, and is the current week running hot. Reads ~/.claude/projects/**/*.jsonl, dedupes to one
// row per billed message, applies a rate card, and emits a report plus a machine-readable snapshot.
//
// WHY TIER-2: it reads the whole transcript tree — a corpus in the low-gigabyte range across a
// thousand-odd files. That is seconds, not milliseconds, and it violates the Tier-1 charter the
// same way closeout-truth.js does. It still honors the no-silent-checks contract via
// lib/contract.js, and its report rides the existing pending-mirror.
//
// EVERY FIGURE IS A FLOOR. The transcripts record tokens; the dollars are reconstructed from a rate
// card applied after the fact, and the long-context (>200K input) premium is not separable from
// these fields. The report says so in its own body — see the caveat block in render().
//
// Usage: node tier2/token-spend.js [--days N] [--stdout]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runCheck } = require('../lib/contract.js');
const L = require('./lib/token-spend-lib.js');

function parseArgs(argv) {
  const opts = { days: null, stdout: false };
  for (let i = 0; i < argv.length; i++) {
    // Default is ALL AVAILABLE history: this is a spend report, and a silently windowed one would
    // under-report the very number the operator came for. --days is opt-in narrowing.
    if (argv[i] === '--days') { const n = Number(argv[++i]); if (Number.isFinite(n) && n > 0) opts.days = n; }
    else if (argv[i] === '--stdout') opts.stdout = true;
  }
  return opts;
}

const usd = n => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tok = n => n.toLocaleString('en-US');
const pct = n => `${n.toFixed(1)}%`;
const cell = x => String(x).replace(/\|/g, '\\|');

function totalTokens(b) { return b.input + b.w5m + b.w1h + b.read + b.output; }

function scan(opts, now) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files = L.walkTranscripts(root);
  const since = opts.days ? now - opts.days * L.DAY_MS : null;
  const c = L.collectUsage(files, { since });
  const agg = L.aggregate(c.byId, now);
  const alert = L.evaluateAlert(agg, now);
  return { root, files, c, agg, alert };
}

function alertLine(a) {
  if (a.suppressed) {
    return `No ${a.priorKey} baseline in range — alert SUPPRESSED (not passed). ` +
      `Trailing-7d ${usd(a.trailingPerDay)}/day over ${a.t7Days} active days.`;
  }
  const verdict = a.alert ? 'ALERT: ' : '';
  const dir = a.pctOver >= 0 ? 'above' : 'below';
  return `${verdict}trailing-7d ${usd(a.trailingPerDay)}/day (${a.t7Days} active days) is ` +
    `${pct(Math.abs(a.pctOver))} ${dir} the ${a.priorKey} average of ${usd(a.priorPerDay)}/day` +
    `${a.alert ? ` — over the +${Math.round((L.ALERT_RATIO - 1) * 100)}% threshold` : ''}.`;
}

function modelRows(agg) {
  const rows = [...agg.models.entries()].sort((a, b) => b[1].cost - a[1].cost);
  const out = ['| Model | Msgs | Total tokens | Cache read | Output | Cost |', '|---|---:|---:|---:|---:|---:|'];
  for (const [name, b] of rows) {
    const cost = name.startsWith('unpriced:') ? 'unpriced' : usd(b.cost);
    out.push(`| ${cell(name)} | ${tok(b.msgs)} | ${tok(totalTokens(b))} | ${tok(b.read)} | ${tok(b.output)} | ${cost} |`);
  }
  return out;
}

function monthRows(agg) {
  const rows = [...agg.months.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const out = ['| Month | Msgs | Total tokens | Cost | Active days | $/day |', '|---|---:|---:|---:|---:|---:|'];
  for (const [k, b] of rows) {
    out.push(`| ${k} | ${tok(b.msgs)} | ${tok(totalTokens(b))} | ${usd(b.cost)} | ${b.days.size} | ${usd(b.cost / b.days.size)} |`);
  }
  return out;
}

function render(s, opts, result, today) {
  const { agg, c, files } = s;
  const g = agg.grand;
  const tt = totalTokens(g);
  const out = [];
  out.push(`# token-spend — ${today}`);
  out.push('');
  out.push(`**Floor estimate ${usd(g.cost)}** across ${tok(g.msgs)} billed messages and ${tok(tt)} tokens ` +
    `(${pct(g.read / tt * 100)} of them cache reads), from ${tok(c.filesWithRows)} of ${tok(files.length)} ` +
    `transcripts over ${g.days.size} active days${opts.days ? `, last ${opts.days}d` : ''}; status ${result.status}.`);
  out.push('');
  // Always rendered, alerting or not: "we checked the burn rate and it is fine" is information the
  // operator needs, and a line that only appears on bad news trains the reader to skim past its absence.
  out.push(alertLine(s.alert));
  out.push('');
  out.push('## Per model');
  out.push('');
  out.push(...modelRows(agg));
  out.push('');
  out.push('## Per calendar month (local time)');
  out.push('');
  out.push(...monthRows(agg));
  out.push('');
  out.push('## Method and caveats');
  out.push('');
  out.push(`- **Floor, not an invoice.** Dollars are reconstructed from a rate card applied to recorded ` +
    `tokens. The long-context (>200K input) premium is not separable from these fields, so true spend ` +
    `is at or above this figure.`);
  out.push(`- **Dedupe.** One row per \`message.id\`, keeping the MAX of each numeric field — Claude Code ` +
    `writes one line per content block, and summing those repeats inflates the bill ~2.8x. Dedupe is ` +
    `global across files: resumed and forked sessions replay history into new transcripts.`);
  out.push(`- **Subagents included.** ${'`<project>/<session>/subagents/**`'} holds ~52% of all billed ` +
    `messages. A top-level-only walk halves the bill.`);
  out.push(`- **Cache-write split.** The 5m/1h split is used where present; any residue between the split ` +
    `and the stated total is assigned to the 5m bucket (the cheaper rate, keeping this a floor). Where ` +
    `no split exists at all, the whole cache write is assumed 5m.`);
  out.push(`- **$/day divides by DISTINCT ACTIVE DAYS** on both sides of the alert — months and the ` +
    `trailing window alike — so the comparison is like-for-like.`);
  out.push(`- ${agg.unpricedMsgs} message(s) carried a model with no rate-card entry: tokens counted, cost 0, ` +
    `listed as \`unpriced\` above.`);
  out.push('');
  out.push('Method: tier2/token-spend.js.');
  return out.join('\n') + '\n';
}

function snapshot(s, opts, result, today) {
  const bucket = b => ({
    msgs: b.msgs, input: b.input, cacheWrite5m: b.w5m, cacheWrite1h: b.w1h,
    cacheRead: b.read, output: b.output, totalTokens: totalTokens(b),
    cost: Math.round(b.cost * 100) / 100, activeDays: b.days.size,
  });
  const obj = {};
  return Object.assign(obj, {
    generated: new Date().toISOString(), date: today, status: result.status,
    days: opts.days, filesScanned: s.files.length, filesWithRows: s.c.filesWithRows,
    rows: s.c.rows, billedMessages: s.agg.grand.msgs,
    grand: bucket(s.agg.grand),
    // Sorted, because this file is committed and diffed: Map insertion order is first-seen order,
    // which reshuffles whenever the walk order changes and turns a no-op run into a noisy diff.
    perModel: Object.fromEntries([...s.agg.models].sort((a, b) => b[1].cost - a[1].cost).map(([k, v]) => [k, bucket(v)])),
    perMonth: Object.fromEntries([...s.agg.months].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, {
      ...bucket(v), costPerDay: Math.round((v.cost / v.days.size) * 100) / 100,
    }])),
    trailing7d: {
      ...bucket(s.agg.trailing7),
      costPerDay: Math.round(s.alert.trailingPerDay * 100) / 100,
    },
    alert: s.alert.alert,
    alertDetail: {
      suppressed: s.alert.suppressed, priorMonth: s.alert.priorKey,
      priorCostPerDay: s.alert.priorPerDay === null ? null : Math.round(s.alert.priorPerDay * 100) / 100,
      pctOverPriorMonth: s.alert.pctOver === null ? null : Math.round(s.alert.pctOver * 10) / 10,
      thresholdRatio: L.ALERT_RATIO,
    },
    floorEstimate: true,
  });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  let s;
  const result = runCheck('token-spend', () => {
    s = scan(opts, now);
    const findings = [];
    // The alert is the ONLY yellow this check mints. Red is reserved for the run being broken —
    // spending money is not a defect, spending it 25% faster than last month is a question, and a
    // report that cried red at a busy week would be muted inside a fortnight.
    if (s.alert.alert) {
      findings.push({
        severity: 'yellow', path: 'token-spend',
        // STABLE SYMPTOM: lib/registry.js hashes sha256(`path|symptom`), so the dollar figures stay
        // OUT of the hashed text and ride as non-hashed fields. Embedding them would mint a fresh id
        // every run and re-announce one unresolved condition daily (the harness-git `ahead` lesson).
        symptom: 'trailing-7d spend rate exceeds the prior month average beyond threshold',
        trailingPerDay: Math.round(s.alert.trailingPerDay * 100) / 100,
        priorPerDay: Math.round(s.alert.priorPerDay * 100) / 100,
        pctOver: Math.round(s.alert.pctOver * 10) / 10,
      });
    }
    // inspected = transcripts that actually yielded usage rows. Zero means the tree moved, the
    // schema changed, or the walk broke — all of which the contract turns into a FAIL rather than a
    // confident "$0.00 spent", which is the exact lie the no-silent-checks rule exists to prevent.
    return { inspected: s.c.filesWithRows, findings };
  });

  if (!s) { process.stderr.write(`token-spend: ${JSON.stringify(result.findings)}\n`); process.exit(2); }
  const outDir = path.join(__dirname, '..', 'state', 'pending-mirror');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${today}-token-spend.md`);
  fs.writeFileSync(outPath, render(s, opts, result, today));
  const jsonPath = path.join(__dirname, '..', 'state', 'token-spend-latest.json');
  fs.writeFileSync(jsonPath, JSON.stringify(snapshot(s, opts, result, today), null, 2) + '\n');
  if (opts.stdout) process.stdout.write(render(s, opts, result, today));
  if (s.alert.alert) process.stdout.write(`ALERT: ${alertLine(s.alert).replace(/^ALERT: /, '')}\n`);
  process.stdout.write(`token-spend: ${result.status} — ${usd(s.agg.grand.cost)} floor over ` +
    `${s.agg.grand.msgs} billed msgs / ${s.agg.months.size} months, trailing-7d ` +
    `${usd(s.alert.trailingPerDay)}/day${s.alert.alert ? ' [ALERT]' : ''} -> ${outPath}\n`);
  process.exit(result.status === 'FAIL' ? 2 : 0);
}

if (require.main === module) main();

module.exports = { parseArgs, render, snapshot, scan, alertLine };
