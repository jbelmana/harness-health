'use strict';
// Unit coverage for the extraction half of closeout-truth: trailer parsing and claim mining.
// Verification (git/gh) is exercised by running the tool live — its ground truth IS the network
// and the repos, which a unit test would only mock into meaninglessness.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { closeoutsFromFile, mineClaims } = require('../tier2/lib/closeout-extract.js');

const trailer = 'Work is done.\n\nSummary:\n- Done: Merged PR #62 and pushed abc123f to origin. ' +
  'All 33 tests pass, 0 failures.\n- Next: **the operator** reviews.';

function line(obj) { return JSON.stringify(obj) + '\n'; }
function writeFixture(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-cot-'));
  const fp = path.join(dir, 'aabbccdd-1234.jsonl');
  fs.writeFileSync(fp, lines.join(''));
  return { fp, project: 'fixture-project', stem: 'aabbccdd', mtime: Date.now() };
}

test('extracts the Done trailer from an assistant line, skips sidechains and users', () => {
  const file = writeFixture([
    line({ type: 'user', message: { content: 'Summary: - Done: decoy in user text' } }),
    line({ type: 'assistant', isSidechain: true, timestamp: '2030-01-01T00:00:00Z', cwd: '/tmp',
      message: { content: [{ type: 'text', text: trailer }] } }),
    line({ type: 'assistant', timestamp: '2030-01-02T00:00:00Z', cwd: '/tmp',
      message: { content: [{ type: 'text', text: trailer }] } }),
  ]);
  const out = closeoutsFromFile(file);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].session, 'aabbccdd');
  assert.match(out[0].done, /Merged PR #62/);
  assert.ok(!out[0].done.includes('- Next:'), 'Done text must stop before Next');
});

test('mines PR, SHA, and tests claims; rejects letterless hex and dedupes', () => {
  const claims = mineClaims({ context: trailer + '\nAlso merged #62 again. Landed 20260114 today.' });
  const types = claims.map(c => `${c.type}:${c.ref}`);
  assert.ok(types.includes('pr-merged:#62'), 'PR claim minted once');
  assert.strictEqual(types.filter(t => t === 'pr-merged:#62').length, 1, 'deduped');
  assert.ok(types.includes('sha-pushed:abc123f'), 'sha claim minted');
  assert.ok(!types.some(t => t.includes('20260114')), 'date-shaped token is not a sha');
  assert.ok(types.includes('tests-pass:suite'), 'tests claim recorded');
});

test('string-content messages and multiple close-outs respect the per-file cap', () => {
  const many = [];
  for (let i = 0; i < 6; i++) {
    many.push(line({ type: 'assistant', timestamp: `2026-08-0${i + 1}T00:00:00Z`, cwd: '/tmp',
      message: { content: trailer.replace('#62', `#7${i}`) } }));
  }
  const out = closeoutsFromFile(writeFixture(many));
  assert.strictEqual(out.length, 3, 'PER_FILE_CAP holds');
  assert.match(out[2].done, /#75/, 'keeps the LAST close-outs, not the first');
});
