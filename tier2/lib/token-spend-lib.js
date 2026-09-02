'use strict';
// token-spend extraction + costing: what the fleet actually SPENT, reconstructed from the usage
// blocks Claude Code already writes into every transcript.
//
// WHY THIS IS RECONSTRUCTION AND NOT A BILL: the transcripts record TOKENS, not dollars. The rate
// card here is applied after the fact, and the long-context premium (>200K input) is not separable
// from these fields, so every number this module produces is a FLOOR. Reports must say so.
//
// THREE MEASURED FACTS drove this file's shape; each is defended at its site below:
//   1. Roughly HALF of all billed messages live in NESTED subagent transcripts -> the walk is
//      recursive.
//   2. The same message.id appears in more than one file -> dedupe is GLOBAL, not per-file.
//   3. The 5m/1h cache-write split sums fractionally SHORT of the stated total -> the residue is
//      assigned rather than dropped.
const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 86400e3;
const ALERT_RATIO = 1.25;   // ballot-locked: trailing-7d $/day >25% over the prior month's $/day

// USD per MTok: [input, cache-write-5m, cache-write-1h, cache-read, output].
//
// Matched on the FAMILY TOKEN, never on a loose version scan. `claude-haiku-4-5-20251001` is a live
// string on this box and it contains "4-5": a naive /-4/ rule files it under opus-4 and bills it at
// 15x. Order is therefore explicit and the patterns are anchored to the family name.
const TIERS = [
  ['opus-4', /opus-4/, [15, 18.75, 30, 1.50, 75]],
  ['opus-5', /opus-5/, [5, 6.25, 10, 0.50, 25]],
  ['fable-5', /fable-5|mythos/, [10, 12.50, 20, 1.00, 50]],
  ['sonnet', /sonnet/, [3, 3.75, 6, 0.30, 15]],
  ['haiku', /haiku/, [1, 1.25, 2, 0.10, 5]],
];

// null = UNPRICED, not free. "<synthetic>" (Claude Code's own local echoes) and any model shipped
// after this table was written both land here: their tokens are still counted and still reported,
// their cost contributes 0, and the report names them so a silent 0 is never mistaken for a real 0.
function tierOf(model) {
  const s = String(model || '');
  for (const [name, re, rates] of TIERS) if (re.test(s)) return { name, rates };
  return null;
}

function num(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; }

// Recursive by necessity. The house helper (tier2/lib/closeout-extract.js) walks ONE level deep
// because a subagent's close-out claim is its orchestrator's problem — correct there, catastrophic
// here: subagent transcripts sit at <project>/<session>/subagents/** (and one level deeper under
// workflows/) and hold roughly HALF of all billed messages. A depth-2 walk would halve the bill.
function walkTranscripts(root) {
  const out = [];
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) out.push(p);
    }
  })(root);
  return out;
}

// One usage block -> the five billable buckets, RECONCILED to the stated cache-write total.
//
// The 5m/1h split is authoritative where it adds up. Measured across a full transcript corpus it
// sums fractionally short of cache_creation_input_tokens on a small minority of rows — well under
// one percent of them, and under one percent of the total. Dropping that residue would
// under-report cache writes, so it is assigned to the 5m bucket: deterministic, reconciles to the
// total exactly, and lands on the CHEAPER of the two write rates — which keeps the whole report a
// floor rather than a number that can drift ABOVE the invoice.
//
// When the split object is absent entirely (older writers), the whole cache write is treated as 5m
// and the report states the assumption. 1h bills at 1.6x the 5m rate, so guessing 5m stays a floor.
function buckets(u) {
  const cc = u.cache_creation || null;
  const stated = num(u.cache_creation_input_tokens);
  const w1h = cc ? num(cc.ephemeral_1h_input_tokens) : 0;
  const split5m = cc ? num(cc.ephemeral_5m_input_tokens) : stated;
  const residue = Math.max(0, stated - split5m - w1h);
  return {
    input: num(u.input_tokens),
    w5m: split5m + residue,
    w1h,
    read: num(u.cache_read_input_tokens),
    output: num(u.output_tokens),
  };
}

function costOf(rec) {
  const t = tierOf(rec.model);
  if (!t) return 0;
  const [pi, p5, p1, pr, po] = t.rates;
  return (rec.input * pi + rec.w5m * p5 + rec.w1h * p1 + rec.read * pr + rec.output * po) / 1e6;
}

// DEDUPE BY message.id KEEPING THE MAX OF EACH NUMERIC FIELD.
//
// Claude Code writes one line per content block, so a multi-block reply repeats its message.id.
// Measured over a full corpus: those repeats are byte-identical copies (max === first on EVERY id in
// the top-level sample, without exception), and the destructive mistake is SUMMING them — sum/max
// lands near three, i.e. a naive sum inflates the bill severalfold. MAX is kept anyway rather than
// first: it is a superset that costs nothing today and stays correct if genuine growing partials
// ever return.
//
// The map is keyed GLOBALLY, across files, because resumed and forked sessions replay prior history
// into the new transcript — a few hundred message.ids were observed in more than one file. Same id =
// same billed API response = one charge. The whole map is tens of megabytes at most; a streaming
// scheme would buy nothing.
function mergeMax(into, from) {
  for (const k of ['input', 'w5m', 'w1h', 'read', 'output']) {
    if (from[k] > into[k]) into[k] = from[k];
  }
}

function collectUsage(files, opts) {
  const o = opts || {};
  const byId = new Map();
  let filesWithRows = 0, rows = 0, skippedNoTs = 0;
  for (const fp of files) {
    // mtime bounds the NEWEST row in a file, so a file last written before the window cannot hold a
    // row inside it — a cheap skip with a day of slack for clock skew. It is only an optimization:
    // the real cut is per-ROW below, because one long session touched today carries rows from weeks
    // back and an mtime-only filter would bill every one of them to the current window.
    if (o.since) {
      let st; try { st = fs.statSync(fp); } catch { continue; }
      if (st.mtimeMs < o.since - DAY_MS) continue;
    }
    let raw;
    try { raw = fs.readFileSync(fp, 'utf8'); } catch { continue; }
    let got = false;
    // Read one FILE at a time, never the tree: a corpus in the low-gigabyte range is orders of magnitude
    // larger than its single biggest transcript, so per-file reads keep peak memory bounded by the
    // largest file rather than the tree. The string prefilter then keeps JSON.parse off the large
    // majority of lines, which carry no usage block at all — the full walk stays a few seconds and
    // tens of megabytes of peak heap.
    for (const line of raw.split('\n')) {
      if (!line.includes('"usage"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!obj || obj.type !== 'assistant') continue;
      const msg = obj.message;
      const u = msg && msg.usage;
      if (!u) continue;
      const ts = Date.parse(obj.timestamp);
      if (!Number.isFinite(ts)) { skippedNoTs++; continue; }
      if (o.since && ts < o.since) continue;
      rows++; got = true;
      const b = buckets(u);
      const id = msg.id || `anon:${obj.uuid}`;
      const prev = byId.get(id);
      if (prev) { mergeMax(prev, b); continue; }
      byId.set(id, { ...b, model: msg.model || '(none)', ts });
    }
    if (got) filesWithRows++;
  }
  return { byId, filesWithRows, rows, skippedNoTs };
}

// LOCAL TIME on purpose, and via the Date accessors rather than a slice of the ISO string. The
// timestamps are UTC-Z: `2030-02-01T00:30:00Z` is JANUARY 31 in this box's timezone, so `.slice(0,7)`
// would file that message under the wrong month, the wrong active day, and the wrong side of the
// trailing-7d boundary. The operator's "month" is the one on the operator's wall.
function monthKey(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
function dayKey(d) { return `${monthKey(d)}-${String(d.getDate()).padStart(2, '0')}`; }

function emptyBucket() {
  return { msgs: 0, input: 0, w5m: 0, w1h: 0, read: 0, output: 0, cost: 0, days: new Set() };
}

function addTo(b, rec, cost, day) {
  b.msgs++; b.cost += cost;
  b.input += rec.input; b.w5m += rec.w5m; b.w1h += rec.w1h;
  b.read += rec.read; b.output += rec.output;
  if (day) b.days.add(day);
}

function aggregate(byId, now) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const cut = nowMs - 7 * DAY_MS;
  const grand = emptyBucket();
  const trailing7 = emptyBucket();
  const models = new Map();
  const months = new Map();
  let unpricedMsgs = 0;
  for (const rec of byId.values()) {
    const cost = costOf(rec);
    const d = new Date(rec.ts);
    const mk = monthKey(d), dk = dayKey(d);
    addTo(grand, rec, cost, dk);
    const t = tierOf(rec.model);
    if (!t) unpricedMsgs++;
    const mName = t ? t.name : `unpriced:${rec.model}`;
    if (!models.has(mName)) models.set(mName, emptyBucket());
    addTo(models.get(mName), rec, cost, dk);
    if (!months.has(mk)) months.set(mk, emptyBucket());
    addTo(months.get(mk), rec, cost, dk);
    // The window is a rolling 7*24h, so it legitimately touches 8 local calendar days. $/day divides
    // by DISTINCT ACTIVE DAYS here exactly as it does for months — same unit on both sides of the
    // alert. Dividing this side by a flat 7 while months divide by active days would compare a
    // 7-day-week rate against a worked-day rate and suppress every real alert (nobody works 7/7).
    if (rec.ts >= cut) addTo(trailing7, rec, cost, dk);
  }
  return { grand, models, months, trailing7, unpricedMsgs };
}

function priorMonthKey(now) {
  const d = now instanceof Date ? now : new Date(now);
  return monthKey(new Date(d.getFullYear(), d.getMonth() - 1, 1));
}

// Alert = trailing-7d $/day more than 25% above the PRIOR CALENDAR MONTH's $/day.
//
// A missing baseline is reported as SUPPRESSED, never as "no alert": with --days N small enough the
// prior month falls out of range entirely, and silently emitting a pass there would be the vacuous
// green this repo's whole contract exists to forbid.
function evaluateAlert(agg, now) {
  const t7Days = agg.trailing7.days.size;
  const trailingPerDay = t7Days ? agg.trailing7.cost / t7Days : 0;
  const priorKey = priorMonthKey(now);
  const prior = agg.months.get(priorKey);
  const priorDays = prior ? prior.days.size : 0;
  if (!prior || !priorDays || prior.cost <= 0) {
    return { alert: false, suppressed: true, trailingPerDay, t7Days, priorKey, priorPerDay: null, pctOver: null };
  }
  const priorPerDay = prior.cost / priorDays;
  // Ratio comparison, not a percentage round-trip: the percentage is for the human, the threshold
  // test stays in the units it was locked in.
  const alert = trailingPerDay > priorPerDay * ALERT_RATIO;
  return {
    alert, suppressed: false, trailingPerDay, t7Days, priorKey, priorPerDay,
    pctOver: (trailingPerDay / priorPerDay - 1) * 100,
  };
}

module.exports = {
  walkTranscripts, collectUsage, aggregate, evaluateAlert, priorMonthKey,
  tierOf, costOf, buckets, monthKey, dayKey, TIERS, ALERT_RATIO, DAY_MS,
};
