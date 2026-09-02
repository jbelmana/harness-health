const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { loadConfig, resolveConfigFile, isExampleConfig } = require('../lib/config.js');

// COVERAGE AS A CONTROL, not as a sentence in a config comment.
//
// The shipped config used to assert in prose that it covered "the complete drift surface". It did
// not — enumeration found an undeclared real-directory twin that had already drifted. A claim
// nobody executes goes stale the moment somebody adds a skill, which is the same silent-green
// failure this whole repo exists to catch, aimed at its own config.
//
// So: enumerate the twins that EXIST ON DISK and require every one to be a declared decision —
// either a mirrorPair (watched) or a mirrorExclusion (deliberately not watched, with a reason).
// A new twin now FAILS this suite.
//
// Scope, stated so the guard is not mistaken for more than it is:
//  · SYMLINKED skill entries are excluded by construction — one file, one home, nothing to diverge.
//  · A pack skill with no installed counterpart is not a twin: there is no second home to compare.
//  · Only `packs/<pack>/skills/<name>` is walked. `.claude-plugin/skills/` is a build artefact of
//    the same content and would double-count every name.
// The OPERATOR'S config when there is one, the shipped example otherwise — the same file the sweep
// itself would read. Forcing the example here would make the guard vacuous for the only person it
// protects; forcing config.json would make a fresh clone fail on a file that is not in the repo.
const CONFIG = resolveConfigFile(path.join(__dirname, '..'), process.env.HH_CONFIG);
const SKILLS = path.join(os.homedir(), '.claude', 'skills');

function packsRootFrom(config) {
  // Derived from the config's own truth paths rather than hard-coded, so the guard follows the
  // pairs if skill-packs ever moves. Distinguishing a broken config from an absent tree matters:
  // one is a defect this test must fail on, the other is another machine.
  const roots = new Set();
  for (const pair of config.mirrorPairs || []) {
    const truth = String((pair && pair.truth) || '');
    const i = truth.indexOf(`${path.sep}packs${path.sep}`);
    if (i > 0) roots.add(truth.slice(0, i + `${path.sep}packs`.length));
  }
  return [...roots];
}

function packSkillNames(packsRoot) {
  const names = new Map();
  for (const pack of fs.readdirSync(packsRoot)) {
    const dir = path.join(packsRoot, pack, 'skills');
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) if (e.isDirectory()) names.set(e.name, path.join(dir, e.name));
  }
  return names;
}

// A live entry is a twin only if it is a REAL directory (a symlink has one home) whose name matches
// a pack skill directory.
function liveTwins(packNames) {
  const out = [];
  for (const name of fs.readdirSync(SKILLS).sort()) {
    const live = path.join(SKILLS, name);
    let st;
    try { st = fs.lstatSync(live); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (packNames.has(name)) out.push({ name, live, truth: packNames.get(name) });
  }
  return out;
}

test('every real-directory pack twin on disk is either watched or explicitly excluded', (t) => {
  const config = loadConfig(CONFIG);
  const roots = packsRootFrom(config);
  // FAIL, not skip: a config with no pack-rooted pair cannot be enumerated, and silently passing
  // would be the vacuous green this guard exists to prevent.
  assert.ok(roots.length, 'no mirrorPair truth path contains a /packs/ segment — the coverage guard cannot enumerate anything');
  const packsRoot = roots.find(r => fs.existsSync(r));
  // SKIP, not fail, and never silently: skill-packs is simply not on this machine.
  if (!packsRoot) return t.skip(`skill-packs packs root not on this machine (${roots.join(', ')}) — twin enumeration skipped, NOT vacuously passed`);
  if (!fs.existsSync(SKILLS)) return t.skip(`${SKILLS} does not exist — twin enumeration skipped, NOT vacuously passed`);

  const twins = liveTwins(packSkillNames(packsRoot));
  assert.ok(twins.length, `no real-directory twins found under ${SKILLS} — enumeration is broken, not clean`);

  const watched = new Set((config.mirrorPairs || []).map(p => path.resolve(String(p.copy || ''))));
  const excluded = new Map((config.mirrorExclusions || []).map(x => [x.name, x.reason]));
  const undeclared = twins.filter(tw => !watched.has(path.resolve(tw.live)) && !excluded.has(tw.name));

  assert.deepEqual(undeclared.map(tw => tw.name), [],
    `undeclared real-directory twin(s) — add a mirrorPair (truth=${undeclared.map(tw => tw.truth).join(', ')}) `
    + 'or a mirrorExclusion with a reason:\n'
    + undeclared.map(tw => `  ${tw.name}\n    truth: ${tw.truth}\n    copy:  ${tw.live}`).join('\n'));

  // An exclusion is a decision on the record, so it must carry a reason someone can audit.
  for (const [name, reason] of excluded) {
    assert.ok(typeof reason === 'string' && reason.length > 40,
      `mirrorExclusion "${name}" needs a real reason explaining why the pack is not truth`);
  }
});

test('skill mirror pairs are DIRECTORY homes, so nothing beside SKILL.md goes unwatched', () => {
  // deep-research carries references/ with 7 further files in both homes; a lone-SKILL.md pair
  // compared 1 of its 8 files and reported the other 7 as neither drifted nor watched.
  const config = loadConfig(CONFIG);
  const skillPairs = (config.mirrorPairs || []).filter(p => String(p.copy || '').includes(`${path.sep}skills${path.sep}`));
  assert.ok(skillPairs.length, 'no skill mirror pairs declared');
  for (const pair of skillPairs) {
    for (const side of ['truth', 'copy']) {
      assert.ok(!String(pair[side]).endsWith('.md'),
        `${pair.name}.${side} points at a file — a directory home watches the whole skill`);
      if (fs.existsSync(pair[side])) {
        assert.ok(fs.statSync(pair[side]).isDirectory(), `${pair.name}.${side} exists but is not a directory`);
      }
    }
  }
});

test('every declared mirror pair resolves on this machine', (t) => {
  // A pair whose truth vanished reports red at runtime, which is correct — but a pair pointing at a
  // path that NEVER existed is a config typo, and it looks identical in the report.
  //
  // SKIP on the shipped example, and say so: "these paths resolve on this machine" is an assertion
  // about an OPERATOR'S config. The example describes a box nobody owns, so failing here would only
  // teach a fresh clone that a red suite is normal — which is how a real red gets ignored later.
  if (isExampleConfig(CONFIG)) {
    return t.skip('no config.json — pair resolution is an operator-config assertion, NOT vacuously passed');
  }
  const config = loadConfig(CONFIG);
  for (const pair of config.mirrorPairs || []) {
    for (const side of ['truth', 'copy']) {
      assert.ok(fs.existsSync(pair[side]), `${pair.name}.${side} does not exist: ${pair[side]}`);
    }
  }
});
