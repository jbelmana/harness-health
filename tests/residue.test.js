const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const check = require('../checks/residue.js');

// Every test builds a throwaway tree and overrides BOTH roots — this suite must never
// read the operator's real ~/.claude (a test that passes only on one machine is not a test).
function tree(seed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-res-'));
  fs.mkdirSync(path.join(root, 'rules'));
  fs.mkdirSync(path.join(root, 'skills'));
  fs.writeFileSync(path.join(root, 'settings.json'), '{}');
  if (seed) seed(root);
  return root;
}
function memFile(root, lines) {
  const f = path.join(root, 'MEMORY.md');
  fs.writeFileSync(f, Array.from({ length: lines }, (_, i) => `- line ${i}`).join('\n') + '\n');
  return f;
}
function run(root, extra) {
  return check({ residueRoot: root, memoryFile: memFile(root, 10), ...(extra || {}) });
}

test('staged rule, unrotated backups, broken skill symlink and SKILL.md-less dir are four findings', () => {
  const root = tree(r => {
    fs.writeFileSync(path.join(r, 'settings.json.bak'), '{}');
    fs.writeFileSync(path.join(r, 'settings.json.bak-merge'), '{}');
    fs.writeFileSync(path.join(r, 'settings.json.bak-2030-01-01'), '{}');
    fs.writeFileSync(path.join(r, 'rules/ultracode.md.staged'), 'x');
    fs.symlinkSync(path.join(r, 'nowhere'), path.join(r, 'skills/ghost'));
    fs.mkdirSync(path.join(r, 'skills/container'));
    fs.mkdirSync(path.join(r, 'skills/real'));
    fs.writeFileSync(path.join(r, 'skills/real/SKILL.md'), '# real');
  });
  const res = run(root);
  assert.equal(res.findings.length, 4, JSON.stringify(res.findings, null, 1));
  assert.ok(res.inspected >= 6);
  const staged = res.findings.find(f => /\.staged$/.test(f.path));
  assert.equal(staged.severity, 'red');
  assert.match(staged.symptom, /never load/i);
  const bak = res.findings.find(f => /backup|\.bak/i.test(f.symptom));
  assert.equal(bak.severity, 'yellow');
  assert.match(bak.symptom, /\b3\b/); // count is reported, not just the fact
  const ghost = res.findings.find(f => /ghost$/.test(f.path));
  assert.equal(ghost.severity, 'red');
  const noSkill = res.findings.find(f => /container$/.test(f.path));
  assert.equal(noSkill.severity, 'yellow');
  assert.match(noSkill.symptom, /SKILL\.md/);
  // the healthy sibling must NOT be flagged — a check that flags everything flags nothing
  assert.ok(!res.findings.some(f => /skills\/real/.test(f.path)));
});

test('two backups are normal rotation, not a finding (threshold is wired, not always-on)', () => {
  const root = tree(r => {
    fs.writeFileSync(path.join(r, 'settings.json.bak'), '{}');
    fs.writeFileSync(path.join(r, 'settings.json.bak-merge'), '{}');
  });
  const res = run(root);
  assert.deepEqual(res.findings, []);
  assert.ok(res.inspected > 0);
});

test('backups are counted across BOTH scanned roots, not just the top level', () => {
  const root = tree(r => {
    fs.writeFileSync(path.join(r, 'settings.json.bak'), '{}');
    fs.writeFileSync(path.join(r, 'rules/a.md.bak'), 'x');
    fs.writeFileSync(path.join(r, 'rules/b.md.bak-old'), 'x');
  });
  const res = run(root);
  assert.equal(res.findings.length, 1);
  assert.match(res.findings[0].symptom, /\b3\b/);
});

test('a staged file is red even when it is the only residue (ANY .staged, no threshold)', () => {
  const root = tree(r => fs.writeFileSync(path.join(r, 'rules/one.md.staged'), 'x'));
  const res = run(root);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].severity, 'red');
});

test('a mass-staging accident is capped at 40 reds and the true total is still reported', () => {
  const root = tree(r => {
    for (let i = 0; i < 45; i++) fs.writeFileSync(path.join(r, `rules/r${i}.md.staged`), 'x');
  });
  const res = run(root);
  assert.equal(res.findings.length, 41); // 40 files + the truncation line, nothing else
  assert.equal(res.findings.filter(f => /\.staged$/.test(f.path)).length, 40);
  const total = res.findings.find(f => /truncated, not dropped/.test(f.symptom));
  assert.equal(total.severity, 'red');
  assert.match(total.symptom, /^45 staged files total/);
});

test('allowlisted skill directory without SKILL.md is exempt', () => {
  const root = tree(r => fs.mkdirSync(path.join(r, 'skills/example-personal')));
  const withOut = run(root);
  assert.equal(withOut.findings.length, 1);
  const withList = run(root, { skillDirAllowlist: ['example-personal'] });
  assert.deepEqual(withList.findings, []);
});

test('a symlink that resolves is healthy — even to a directory with no SKILL.md', () => {
  const root = tree(r => {
    const pack = path.join(r, 'pack');
    fs.mkdirSync(pack);
    fs.symlinkSync(pack, path.join(r, 'skills/linked'));
  });
  assert.deepEqual(run(root).findings, []);
});

test('MEMORY.md over the soft ceiling is yellow, under it is silent, missing is a blind probe', () => {
  const root = tree();
  const under = check({ residueRoot: root, memoryFile: memFile(root, 170) });
  assert.deepEqual(under.findings, []);
  const over = check({ residueRoot: root, memoryFile: memFile(root, 171) });
  assert.equal(over.findings.length, 1);
  assert.equal(over.findings[0].severity, 'yellow');
  assert.match(over.findings[0].symptom, /171\/200/);
  // never red: red is FAIL by contract, and "the index is getting long" is not a broken harness
  const huge = check({ residueRoot: root, memoryFile: memFile(root, 400) });
  assert.equal(huge.findings[0].severity, 'yellow');
  const gone = check({ residueRoot: root, memoryFile: path.join(root, 'no-such-MEMORY.md') });
  assert.equal(gone.findings.length, 1);
  assert.equal(gone.findings[0].severity, 'yellow');
  assert.match(gone.findings[0].symptom, /blind|missing/i);
});

test('an unreadable skills root is red — an unverifiable surface is the silent-green class', () => {
  const root = tree();
  fs.rmSync(path.join(root, 'skills'), { recursive: true });
  const res = check({ residueRoot: root, memoryFile: memFile(root, 10) });
  assert.ok(res.findings.some(f => f.severity === 'red' && /skills/.test(f.path)));
});

test('a missing rules/ subdir is silent, but an unreadable harness root is red', () => {
  const root = tree();
  fs.rmSync(path.join(root, 'rules'), { recursive: true });
  assert.deepEqual(check({ residueRoot: root, memoryFile: memFile(root, 10) }).findings, []);
  const gone = check({ residueRoot: path.join(root, 'not-a-dir'), memoryFile: memFile(root, 10) });
  assert.ok(gone.findings.some(f => f.severity === 'red'));
});

test('every finding carries severity, path and symptom (registry keys on path|symptom)', () => {
  const root = tree(r => {
    fs.writeFileSync(path.join(r, 'rules/x.md.staged'), 'x');
    fs.symlinkSync(path.join(r, 'gone'), path.join(r, 'skills/ghost'));
  });
  for (const f of run(root).findings) {
    assert.ok(['red', 'yellow'].includes(f.severity));
    assert.ok(f.path && path.isAbsolute(f.path), `not absolute: ${f.path}`);
    assert.ok(typeof f.symptom === 'string' && f.symptom.length > 10);
  }
});
