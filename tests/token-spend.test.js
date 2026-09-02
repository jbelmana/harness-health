'use strict';
// Unit coverage for token-spend's costing core: the dedupe rule, the rate card, month bucketing in
// local time, and both sides of the alert threshold.
//
// The fixture is a synthetic transcript tree in a tmpdir, shaped exactly like ~/.claude/projects —
// including a NESTED subagents/ directory, because a depth-2 walk would silently halve the bill on
// the real box and a fixture without nesting could never catch that regression.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const L = require('../tier2/lib/token-spend-lib.js');

const MTOK = 1e6;

function line(o) { return JSON.stringify(o) + '\n'; }

// One assistant usage row. `id` is what dedupe keys on; `out` is the field the MAX rule protects.
function row(id, model, ts, u) {
  return line({
    type: 'assistant', uuid: `u-${id}-${Math.random()}`, timestamp: ts,
    message: {
      id, model,
      usage: {
        input_tokens: u.input || 0,
        cache_creation_input_tokens: u.cc || 0,
        cache_read_input_tokens: u.read || 0,
        output_tokens: u.output || 0,
        ...(u.split === false ? {} : { cache_creation: { ephemeral_5m_input_tokens: u.c5 || 0, ephemeral_1h_input_tokens: u.c1 || 0 } }),
      },
    },
  });
}

// Builds <root>/<project>/session.jsonl plus <root>/<project>/<session>/subagents/agent.jsonl.
function tree(topLines, subLines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-ts-'));
  const proj = path.join(root, '-Users-x-Project');
  const subs = path.join(proj, 'sess-1', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), (topLines || []).join(''));
  if (subLines && subLines.length) fs.writeFileSync(path.join(subs, 'agent-a1.jsonl'), subLines.join(''));
  return root;
}

// A local-time timestamp with a known wall-clock date, emitted as the UTC-Z string the real
// transcripts carry. Using this (not a hand-written Z literal) is what makes the month-bucketing
// assertions independent of the machine's timezone.
function localTs(y, m, d, h) { return new Date(y, m - 1, d, h == null ? 12 : h, 0, 0).toISOString(); }

test('dedupe keeps the MAX of each field across streaming partials, never the sum', () => {
  const id = 'msg_partial';
  const root = tree([
    row(id, 'claude-opus-5', localTs(2030, 8, 10), { input: 10, output: 100, read: 5, c5: 20 }),
    row(id, 'claude-opus-5', localTs(2030, 8, 10), { input: 10, output: 450, read: 5, c5: 20 }),
    row(id, 'claude-opus-5', localTs(2030, 8, 10), { input: 10, output: 900, read: 5, c5: 20 }),
  ]);
  const c = L.collectUsage(L.walkTranscripts(root), {});
  assert.strictEqual(c.rows, 3, 'all three partial lines are read');
  assert.strictEqual(c.byId.size, 1, 'three lines collapse to one billed message');
  const rec = c.byId.get(id);
  assert.strictEqual(rec.output, 900, 'MAX output wins (not 100 first, not 1450 summed)');
  assert.strictEqual(rec.input, 10, 'non-growing fields are not multiplied');
  assert.strictEqual(rec.read, 5);
});

test('dedupe is global across files — a message.id replayed into a second transcript bills once', () => {
  const id = 'msg_replayed';
  const mk = () => row(id, 'claude-opus-5', localTs(2030, 8, 10), { out: 1000 });
  const root = tree([mk()], [mk()]);
  const files = L.walkTranscripts(root);
  assert.strictEqual(files.length, 2, 'the walk descends into subagents/');
  const c = L.collectUsage(files, {});
  assert.strictEqual(c.byId.size, 1, 'same id in two files is one billed response');
  assert.strictEqual(c.filesWithRows, 2, 'both files still count as inspected');
});

test('rate card routes the real model strings, including the haiku-4-5 trap', () => {
  assert.strictEqual(L.tierOf('claude-opus-4-8').name, 'opus-4');
  assert.strictEqual(L.tierOf('claude-opus-5').name, 'opus-5');
  assert.strictEqual(L.tierOf('claude-fable-5').name, 'fable-5');
  // Contains "4-5": a loose version scan files this under opus-4 and bills it at 15x.
  assert.strictEqual(L.tierOf('claude-haiku-4-5-20251001').name, 'haiku');
  assert.strictEqual(L.tierOf('claude-sonnet-4-5-20250929').name, 'sonnet');
  assert.strictEqual(L.tierOf('<synthetic>'), null, 'unknown models are unpriced, not mispriced');
  assert.strictEqual(L.tierOf(undefined), null);
});

test('pricing math is exact for two models at one MTok per bucket', () => {
  const base = { input: MTOK, w5m: MTOK, w1h: MTOK, read: MTOK, output: MTOK };
  // opus-4: 15 + 18.75 + 30 + 1.50 + 75
  assert.strictEqual(L.costOf({ ...base, model: 'claude-opus-4-8' }), 140.25);
  // opus-5: 5 + 6.25 + 10 + 0.50 + 25
  assert.strictEqual(L.costOf({ ...base, model: 'claude-opus-5' }), 46.75);
  // haiku: 1 + 1.25 + 2 + 0.10 + 5
  assert.strictEqual(L.costOf({ ...base, model: 'claude-haiku-4-5-20251001' }), 9.35);
  assert.strictEqual(L.costOf({ ...base, model: '<synthetic>' }), 0, 'unpriced contributes zero cost');
});

test('cache-write residue is assigned to 5m so the split reconciles to the stated total', () => {
  // Live shape: split says 6,208 but the stated total is 8,074 — the 1,866 difference must not vanish.
  const b = L.buckets({ cache_creation_input_tokens: 8074, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 6208 } });
  assert.strictEqual(b.w1h, 6208);
  assert.strictEqual(b.w5m, 1866, 'residue lands on the cheaper 5m rate');
  assert.strictEqual(b.w5m + b.w1h, 8074, 'reconciles to the stated total exactly');
  // No split object at all: the whole write is assumed 5m, per the documented fallback.
  const f = L.buckets({ cache_creation_input_tokens: 500 });
  assert.strictEqual(f.w5m, 500);
  assert.strictEqual(f.w1h, 0);
});

test('months bucket by LOCAL calendar date and $/day divides by distinct active days', () => {
  const root = tree([
    row('a', 'claude-opus-5', localTs(2030, 7, 20), { output: MTOK }),   // July, day 1
    row('b', 'claude-opus-5', localTs(2030, 7, 20, 18), { output: MTOK }), // July, SAME day
    row('c', 'claude-opus-5', localTs(2030, 7, 22), { output: MTOK }),   // July, day 2
    row('d', 'claude-opus-5', localTs(2030, 8, 3), { output: MTOK }),    // August
  ]);
  const c = L.collectUsage(L.walkTranscripts(root), {});
  const agg = L.aggregate(c.byId, new Date(localTs(2030, 8, 10)).getTime());
  assert.deepStrictEqual([...agg.months.keys()].sort(), ['2030-07', '2030-08']);
  const jul = agg.months.get('2030-07');
  assert.strictEqual(jul.msgs, 3);
  assert.strictEqual(jul.days.size, 2, 'two messages on one day is ONE active day');
  assert.strictEqual(jul.cost, 75, '3 MTok output at opus-5 $25/MTok');
  assert.strictEqual(jul.cost / jul.days.size, 37.5, '$/day uses active days, not calendar days');
  assert.strictEqual(agg.models.get('opus-5').msgs, 4);
});

// The alert threshold, both sides. `now` is injected, so the fixture places rows relative to it and
// the test does not drift with the wall clock.
function alertFixture(trailingMtokPerDay) {
  const now = new Date(2030, 7, 20, 12, 0, 0).getTime(); // 2030-08-20 local
  const lines = [];
  // Prior calendar month = July: 4 MTok output over 2 active days -> opus-5 $100 -> $50/day.
  lines.push(row('p1', 'claude-opus-5', localTs(2030, 7, 10), { output: 2 * MTOK }));
  lines.push(row('p2', 'claude-opus-5', localTs(2030, 7, 11), { output: 2 * MTOK }));
  // Trailing 7d: two active days inside the window, each carrying the given output.
  lines.push(row('t1', 'claude-opus-5', new Date(now - 2 * L.DAY_MS).toISOString(), { output: trailingMtokPerDay * MTOK }));
  lines.push(row('t2', 'claude-opus-5', new Date(now - 1 * L.DAY_MS).toISOString(), { output: trailingMtokPerDay * MTOK }));
  const c = L.collectUsage(L.walkTranscripts(tree(lines)), {});
  const agg = L.aggregate(c.byId, now);
  return { agg, alert: L.evaluateAlert(agg, now) };
}

test('alert fires only above +25% over the prior calendar month $/day', () => {
  // Baseline is $50/day, so the threshold sits at $62.50/day.
  // 2 MTok/day at $25/MTok = $50/day = +0% -> quiet.
  const under = alertFixture(2);
  assert.strictEqual(under.alert.priorKey, '2030-07');
  assert.strictEqual(under.alert.priorPerDay, 50);
  assert.strictEqual(under.alert.trailingPerDay, 50);
  assert.strictEqual(under.alert.alert, false, 'at parity the alert stays quiet');

  // 2.4 MTok/day = $60/day = +20% -> still under the threshold.
  const justUnder = alertFixture(2.4);
  assert.strictEqual(justUnder.alert.trailingPerDay, 60);
  assert.strictEqual(justUnder.alert.alert, false, '+20% is under the +25% line');

  // 3 MTok/day = $75/day = +50% -> fires.
  const over = alertFixture(3);
  assert.strictEqual(over.alert.trailingPerDay, 75);
  assert.strictEqual(over.alert.alert, true, '+50% is over the +25% line');
  assert.strictEqual(Math.round(over.alert.pctOver), 50);
  assert.strictEqual(over.alert.suppressed, false);
});

test('a missing prior-month baseline is SUPPRESSED, never reported as a quiet pass', () => {
  const now = new Date(2030, 7, 20, 12, 0, 0).getTime();
  const root = tree([row('only', 'claude-opus-5', new Date(now - L.DAY_MS).toISOString(), { output: MTOK })]);
  const c = L.collectUsage(L.walkTranscripts(root), {});
  const a = L.evaluateAlert(L.aggregate(c.byId, now), now);
  assert.strictEqual(a.suppressed, true, 'no July data means no baseline');
  assert.strictEqual(a.alert, false);
  assert.strictEqual(a.priorPerDay, null);
  assert.strictEqual(a.priorKey, '2030-07');
});

test('--days windows by ROW timestamp, not by file mtime', () => {
  const now = Date.now();
  // One file (mtime = now) holding an old row and a fresh one: the old row must fall out of a
  // 7-day window even though the file itself was just written.
  const root = tree([
    row('old', 'claude-opus-5', new Date(now - 40 * L.DAY_MS).toISOString(), { output: MTOK }),
    row('new', 'claude-opus-5', new Date(now - 1 * L.DAY_MS).toISOString(), { output: MTOK }),
  ]);
  const files = L.walkTranscripts(root);
  assert.strictEqual(L.collectUsage(files, {}).byId.size, 2, 'unwindowed keeps both');
  const win = L.collectUsage(files, { since: now - 7 * L.DAY_MS });
  assert.strictEqual(win.byId.size, 1, 'the 40-day-old row is excluded');
  assert.ok(win.byId.has('new'));
});

test('rows without a parseable timestamp are counted as skipped, never silently billed', () => {
  const root = tree([
    line({ type: 'assistant', message: { id: 'no-ts', model: 'claude-opus-5', usage: { output_tokens: 500 } } }),
    row('ok', 'claude-opus-5', localTs(2030, 8, 10), { output: MTOK }),
  ]);
  const c = L.collectUsage(L.walkTranscripts(root), {});
  assert.strictEqual(c.skippedNoTs, 1);
  assert.strictEqual(c.byId.size, 1, 'only the dated row is billed');
});

test('non-assistant lines and usage-free assistant lines are ignored', () => {
  const root = tree([
    line({ type: 'user', timestamp: localTs(2030, 8, 10), message: { usage: { output_tokens: 999 } } }),
    line({ type: 'assistant', timestamp: localTs(2030, 8, 10), message: { id: 'x', model: 'claude-opus-5' } }),
    row('real', 'claude-opus-5', localTs(2030, 8, 10), { output: MTOK }),
  ]);
  const c = L.collectUsage(L.walkTranscripts(root), {});
  assert.strictEqual(c.byId.size, 1);
  assert.strictEqual(c.rows, 1, 'a user line carrying a usage block is not spend');
});
