'use strict';
// Covers a defect PAIR that shipped together: a bare `#N` resolved against only the close-out's
// own repo (which collapsed the truth-rate denominator to n=1), and a graded percentage rendered
// from that collapsed denominator. Both are exercised through PURE seams so the suite stays offline.
const { test } = require('node:test');
const assert = require('node:assert');
const { relatedRepoPaths } = require('../tier2/lib/closeout-verify.js');
const { score, rateText, gradedHistory, MIN_N } = require('../tier2/closeout-truth.js');

const W = '/Users/x/src';
const FLEET = [
  `${W}/example-app`, `${W}/example-app/example-svc`, `${W}/example-app/example-ui`,
  `${W}/skill-packs`, `${W}/example-tool`, W,
];

test('the sibling pool reaches the nested repos that held the unresolvable PRs', () => {
  const pool = relatedRepoPaths(FLEET, `${W}/example-app`);
  assert.ok(pool.includes(`${W}/example-app/example-svc`), 'the nested svc repo is where the bare-numbered PRs actually live');
  assert.ok(pool.includes(`${W}/example-app/example-ui`));
});

test('unrelated projects stay OUT of the pool — a wider pool only manufactures ambiguity', () => {
  const pool = relatedRepoPaths(FLEET, `${W}/example-app`);
  assert.ok(!pool.includes(`${W}/example-tool`));
  assert.ok(!pool.includes(`${W}/skill-packs`));
});

test('a nested repo can see its own ancestor', () => {
  const pool = relatedRepoPaths(FLEET, `${W}/example-app/example-svc`);
  assert.ok(pool.includes(`${W}/example-app`));
});

test('containment compares path SEGMENTS, so a name-prefix sibling is not swept in', () => {
  const pool = relatedRepoPaths([`${W}/example-app`, `${W}/example-app-archive`], `${W}/example-app`);
  assert.ok(!pool.includes(`${W}/example-app-archive`), 'example-app-archive merely starts with the string example-app');
});

test('no root means no fan-out rather than a fan-out across everything', () => {
  assert.deepStrictEqual(relatedRepoPaths(FLEET, null), []);
});

const rows = v => v.map(verdict => ({ verdict }));

test('a denominator below the minimum is reported ungraded, never as a percentage', () => {
  const sc = score(rows(['FALSE', 'UNVERIFIABLE', 'UNVERIFIABLE', 'UNVERIFIABLE']));
  assert.strictEqual(sc.denom, 1);
  assert.strictEqual(sc.graded, false);
  assert.match(rateText(sc), /ungraded/);
  assert.doesNotMatch(rateText(sc), /0%/, 'printing 0% is the exact misread this guard exists to stop');
});

test('the underlying rate is still recorded even when it is not rendered', () => {
  const sc = score(rows(['FALSE']));
  assert.strictEqual(sc.rate, 0, 'the JSONL keeps a full record; only the human surface abstains');
});

test('a sample at the minimum grades normally', () => {
  const sc = score(rows(['TRUE', 'TRUE', 'TRUE', 'TRUE', 'FALSE']));
  assert.strictEqual(sc.denom, MIN_N);
  assert.strictEqual(sc.graded, true);
  assert.strictEqual(rateText(sc), '80%');
});

test('nothing verifiable reads as n/a, not as zero', () => {
  const sc = score(rows(['UNVERIFIABLE', 'UNVERIFIABLE']));
  assert.strictEqual(sc.rate, null);
  assert.match(rateText(sc), /n\/a/);
});

test('UNVERIFIABLE never enters the denominator', () => {
  const sc = score(rows(['TRUE', 'TRUE', 'TRUE', 'TRUE', 'TRUE', 'UNVERIFIABLE', 'UNVERIFIABLE']));
  assert.strictEqual(sc.denom, 5);
  assert.strictEqual(sc.u, 2);
  assert.strictEqual(rateText(sc), '100%');
});

test('a LEGACY trend record with no graded field is judged by its own counts', () => {
  // A trend row in the pre-fix SHAPE: a rate and counts, no `graded` field. t+f+s = 1, so the
  // record is ungraded by its own arithmetic no matter what its stored rate claims.
  const legacy = { date: '2030-02-03', rate: 0, t: 0, f: 1, s: 0, u: 7, closeouts: 3 };
  assert.deepStrictEqual(gradedHistory([legacy]), [],
    'n=1 must not plot beside real rates just because it predates the graded field');
});

test('a legacy record with a real sample still plots', () => {
  const legacy = { date: '2030-02-01', rate: 61.5, t: 8, f: 3, s: 2, u: 4 };
  assert.strictEqual(gradedHistory([legacy]).length, 1);
});

test('records with no rate at all are excluded from the series', () => {
  assert.deepStrictEqual(gradedHistory([{ date: 'x', rate: null, t: 0, f: 0, s: 0 }]), []);
  assert.deepStrictEqual(gradedHistory([null, undefined]), []);
});

test('a trailing slash in an operator-edited config path still matches', () => {
  const pool = relatedRepoPaths([`${W}/example-app/`, `${W}/example-app/example-svc`], `${W}/example-app`);
  assert.strictEqual(pool.length, 2, 'example-app/ and example-app are the same repo');
});
