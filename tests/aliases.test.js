'use strict';
// The regression under test: workspace/docs/found-issues.md reverted from a relative
// symlink to a regular file, kept working, and forked from its canonical copy for a full day.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const aliases = require('../checks/aliases.js');
const { checkAlias } = aliases;

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-alias-'));
  fs.mkdirSync(path.join(d, 'canon'), { recursive: true });
  fs.mkdirSync(path.join(d, 'view'), { recursive: true });
  fs.writeFileSync(path.join(d, 'canon', 'ledger.md'), '# ledger\n');
  return d;
}

test('a healthy relative alias reports nothing', () => {
  const d = sandbox();
  const p = path.join(d, 'view', 'ledger.md');
  fs.symlinkSync('../canon/ledger.md', p);
  assert.strictEqual(checkAlias({ path: p, target: '../canon/ledger.md' }), null);
});

test('THE REGRESSION: a symlink replaced by a regular file is RED even though it reads fine', () => {
  const d = sandbox();
  const p = path.join(d, 'view', 'ledger.md');
  fs.writeFileSync(p, '# ledger\nplus three entries canonical never got\n');
  const f = checkAlias({ path: p, target: '../canon/ledger.md' });
  assert.strictEqual(f.severity, 'red');
  assert.match(f.symptom, /not a symlink/);
  assert.ok(fs.readFileSync(p, 'utf8').length > 0, 'the file still reads — that is why nothing else caught it');
});

test('an absolute target that resolves to the same file is still RED', () => {
  const d = sandbox();
  const p = path.join(d, 'view', 'ledger.md');
  const abs = path.join(d, 'canon', 'ledger.md');
  fs.symlinkSync(abs, p);
  assert.strictEqual(fs.readFileSync(p, 'utf8'), '# ledger\n', 'it resolves correctly today');
  const f = checkAlias({ path: p, target: '../canon/ledger.md' });
  assert.strictEqual(f.severity, 'red');
  assert.match(f.symptom, /declared as/);
});

test('a dangling alias is RED', () => {
  const d = sandbox();
  const p = path.join(d, 'view', 'ledger.md');
  fs.symlinkSync('../canon/gone.md', p);
  const f = checkAlias({ path: p, target: '../canon/gone.md' });
  assert.strictEqual(f.severity, 'red');
  assert.match(f.symptom, /dangling/);
});

test('a missing alias is RED, not a quiet skip', () => {
  const d = sandbox();
  const f = checkAlias({ path: path.join(d, 'view', 'never-made.md'), target: '../canon/ledger.md' });
  assert.strictEqual(f.severity, 'red');
  assert.match(f.symptom, /missing entirely/);
});

test('a row with no path is a config defect, not a pass', () => {
  const f = checkAlias({ target: '../canon/ledger.md' });
  assert.strictEqual(f.severity, 'red');
  assert.match(f.symptom, /config defect/);
});

test('an empty aliases list says so out loud instead of passing green', () => {
  const r = aliases({ aliases: [] });
  assert.strictEqual(r.inspected, 1, 'inspected 0 would FAIL as vacuous; this looked at the config');
  assert.strictEqual(r.findings[0].severity, 'yellow');
  assert.match(r.findings[0].symptom, /inert/);
});

test('inspected counts every declared alias, so the check can never look at nothing silently', () => {
  const d = sandbox();
  const a = path.join(d, 'view', 'a.md'); const b = path.join(d, 'view', 'b.md');
  fs.symlinkSync('../canon/ledger.md', a);
  fs.symlinkSync('../canon/ledger.md', b);
  const r = aliases({ aliases: [{ path: a, target: '../canon/ledger.md' }, { path: b, target: '../canon/ledger.md' }] });
  assert.strictEqual(r.inspected, 2);
  assert.deepStrictEqual(r.findings, []);
});
