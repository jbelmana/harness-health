const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const check = require('../checks/skills-lint.js');
const { runCheck } = require('../lib/contract.js');

// Every test builds a throwaway skills tree — this suite must never lint the operator's real
// ~/.claude/skills (residue.test.js's rule: a test that passes only on one machine is not a test).
function tree(seed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-skl-'));
  if (seed) seed(root);
  return root;
}
function skill(root, name, frontmatter) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n${frontmatter}\n---\n\n# ${name}\n`);
  return dir;
}
const chars = n => 'a'.repeat(n);

test('a description under 48 chars is ambiguous; a real one is silent', () => {
  const root = tree(r => {
    skill(r, 'thin', `description: ${chars(20)}`);
    skill(r, 'edge', `description: ${chars(47)}`);
    skill(r, 'fine', `description: ${chars(48)}`);
    skill(r, 'rich', `description: ${chars(300)}`);
  });
  const res = check({ skillsRoot: root });
  assert.equal(res.inspected, 4); // every SKILL.md parsed, not just the flagged ones
  assert.equal(res.findings.length, 2, JSON.stringify(res.findings, null, 1));
  for (const f of res.findings) {
    assert.equal(f.severity, 'yellow');
    assert.match(f.symptom, /^ambiguous_short_description/); // T13 matches on this prefix
  }
  assert.match(res.findings.find(f => /thin/.test(f.path)).symptom, /\b20\b/);
  assert.ok(!res.findings.some(f => /fine|rich/.test(f.path)));
});

test('YAML quotes are syntax, not budget — a quoted description is measured unquoted', () => {
  const root = tree(r => {
    skill(r, 'quoted-ok', `description: "${chars(60)}"`);
    skill(r, 'quoted-thin', `description: "${chars(20)}"`);
  });
  const res = check({ skillsRoot: root });
  assert.equal(res.findings.length, 1);
  assert.match(res.findings[0].path, /quoted-thin/);
  assert.match(res.findings[0].symptom, /\b20\b/); // 20, not 22 — the quotes were stripped
});

test('a missing or empty description is the same defect as a thin one', () => {
  const root = tree(r => {
    skill(r, 'no-desc', 'when_to_use: whenever');
    skill(r, 'empty-desc', 'description:');
    fs.mkdirSync(path.join(r, 'no-frontmatter'));
    fs.writeFileSync(path.join(r, 'no-frontmatter', 'SKILL.md'), '# just a body\n');
  });
  const res = check({ skillsRoot: root });
  assert.equal(res.inspected, 3);
  assert.equal(res.findings.length, 3);
  for (const f of res.findings) {
    assert.equal(f.severity, 'yellow');
    assert.match(f.symptom, /^ambiguous_short_description/);
    assert.match(f.symptom, /no description/);
  }
});

test('description plus when_to_use at 1200 chars risks the 1536-char listing budget', () => {
  const root = tree(r => {
    skill(r, 'under', `description: ${chars(600)}\nwhen_to_use: ${chars(599)}`);
    skill(r, 'over', `description: ${chars(600)}\nwhen_to_use: ${chars(600)}`);
    skill(r, 'long-desc-alone', `description: ${chars(1300)}`);
  });
  const res = check({ skillsRoot: root });
  assert.equal(res.findings.length, 2, JSON.stringify(res.findings.map(f => f.path)));
  for (const f of res.findings) {
    assert.equal(f.severity, 'yellow');
    assert.match(f.symptom, /^description_listing_budget_risk/); // T13 matches on this prefix
    assert.match(f.symptom, /1536/); // the hard cap is named so the operator knows the headroom
  }
  assert.match(res.findings.find(f => /over/.test(f.path)).symptom, /1200/);
  assert.ok(!res.findings.some(f => /under/.test(f.path)));
});

test('one skill can be both thin and over budget — both are true, both are reported', () => {
  const root = tree(r => skill(r, 'both', `description: ${chars(40)}\nwhen_to_use: ${chars(1200)}`));
  const res = check({ skillsRoot: root });
  assert.equal(res.inspected, 1);
  assert.equal(res.findings.length, 2);
  assert.equal(res.findings.filter(f => /^ambiguous_short_description/.test(f.symptom)).length, 1);
  assert.equal(res.findings.filter(f => /^description_listing_budget_risk/.test(f.symptom)).length, 1);
});

test('a directory with no SKILL.md is residue.js\'s finding, not this one', () => {
  const root = tree(r => {
    fs.mkdirSync(path.join(r, 'example-pack')); // pack container — residue.js owns it
    skill(r, 'real', `description: ${chars(60)}`);
  });
  const res = check({ skillsRoot: root });
  assert.deepEqual(res.findings, []);
  assert.equal(res.inspected, 1); // the container was not parsed, so it is not counted
});

test('symlinked skills are followed; a dangling one is skipped, not mis-linted', () => {
  const root = tree(r => {
    const pack = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-pack-'));
    fs.mkdirSync(path.join(pack, 'linked'));
    fs.writeFileSync(path.join(pack, 'linked', 'SKILL.md'), `---\ndescription: ${chars(20)}\n---\n`);
    fs.symlinkSync(path.join(pack, 'linked'), path.join(r, 'linked'));
    fs.symlinkSync(path.join(r, 'nowhere'), path.join(r, 'ghost'));
  });
  const res = check({ skillsRoot: root });
  assert.equal(res.inspected, 1);
  assert.equal(res.findings.length, 1);
  assert.match(res.findings[0].path, /linked/);
});

// root only: a file whose mode is 000 is still readable by uid 0, so the assertion would invert.
// The tree carries a READABLE sibling on purpose. A lone unreadable skill is now 1-of-1, which the
// all-unreadable escalation below turns red — and a one-skill tree here would have pinned the very
// behaviour that escalation exists to replace, the way the earlier `inspected: 0` assertion pinned
// its own bug. One skill unreadable among others is still a yellow ABOUT THAT SKILL.
test('a SKILL.md that cannot be read is reported, never silently skipped', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, () => {
  const root = tree(r => { skill(r, 'locked', `description: ${chars(60)}`); skill(r, 'fine', `description: ${chars(60)}`); });
  const file = path.join(root, 'locked', 'SKILL.md');
  fs.chmodSync(file, 0o000);
  const res = check({ skillsRoot: root });
  fs.chmodSync(file, 0o644); // restored before any assertion can throw and leak the mode
  // COUNTED, though never parsed: the file was probed, and the probe is the inspected item (the
  // unreadable-ROOT branch has counted itself since T9 for the same reason). Pinning 0 here pinned
  // the bug — a tree whose SKILL.md files are ALL unreadable reported inspected:0, and
  // lib/contract.js stacked a synthetic "inspected zero items" red on top of the real yellows.
  assert.equal(res.inspected, 2);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].severity, 'yellow');
  assert.match(res.findings[0].symptom, /unreadable/);
  assert.match(res.findings[0].path, /locked/);
});

// EVERY skill unreadable is ONE environmental fact — a bad `chmod -R`, a half-restored backup, a
// TCC denial — not N defects. As N yellows it was strictly worse than useless: a WARN rather than a
// FAIL, capped at 40 so the true scale was a footnote, and 40 rows of noise burying every other
// check's findings in the notifier.
test('EVERY skill unreadable is ONE red about the machine, not N yellows about the skills', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, (t) => {
  const root = tree(r => { for (let i = 0; i < 6; i++) skill(r, `s${i}`, `description: ${chars(60)}`); });
  const files = fs.readdirSync(root).map(n => path.join(root, n, 'SKILL.md'));
  for (const f of files) fs.chmodSync(f, 0o000);
  let readable = true; try { fs.readFileSync(files[0]); } catch { readable = false; }
  if (readable) { for (const f of files) fs.chmodSync(f, 0o644); return t.skip('cannot make a file unreadable here'); }
  const r = runCheck('skills-lint', () => check({ skillsRoot: root }));
  for (const f of files) fs.chmodSync(f, 0o644);
  assert.equal(r.inspected, 6, 'every probed file is still an inspected item');
  assert.equal(r.status, 'FAIL');
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(r.findings[0].severity, 'red');
  assert.equal(r.findings[0].path, root, 'the finding must name the ROOT — no single file is actionable');
  assert.match(r.findings[0].symptom, /every SKILL\.md is unreadable/);
  // count off the hashed surface, so the id does not move as the skill count does
  assert.equal(r.findings[0].unreadable, 6);
  assert.ok(!/\d/.test(r.findings[0].symptom), `a number reached the hashed symptom: ${r.findings[0].symptom}`);
});

test('an unreadable skills root is ONE red — the probe counts itself, so no synthetic red is added', () => {
  const r = runCheck('skills-lint', () => check({ skillsRoot: path.join(os.tmpdir(), 'hh-skl-does-not-exist') }));
  assert.equal(r.inspected, 1); // 0 would make lib/contract.js append "inspected zero items" on top
  assert.equal(r.status, 'FAIL');
  assert.equal(r.findings.length, 1, JSON.stringify(r.findings, null, 1));
  assert.equal(r.findings[0].severity, 'red');
  assert.match(r.findings[0].symptom, /unverifiable/);
});

test('a pack-wide description regression is capped at 40 and the true total is still reported', () => {
  const root = tree(r => { for (let i = 0; i < 45; i++) skill(r, `s${i}`, 'description: short'); });
  const res = check({ skillsRoot: root });
  assert.equal(res.inspected, 45);
  assert.equal(res.findings.length, 41);
  const total = res.findings.find(f => /truncated, not dropped/.test(f.symptom));
  assert.equal(total.severity, 'yellow');
  assert.match(total.symptom, /^45 /);
});

test('every finding carries severity, an absolute path and a symptom (registry keys on path|symptom)', () => {
  const root = tree(r => skill(r, 'thin', 'description: short'));
  for (const f of check({ skillsRoot: root }).findings) {
    assert.ok(['red', 'yellow'].includes(f.severity));
    assert.ok(path.isAbsolute(f.path), `not absolute: ${f.path}`);
    assert.ok(typeof f.symptom === 'string' && f.symptom.length > 10);
  }
});
