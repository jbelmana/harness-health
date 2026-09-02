'use strict';
// A miniature of the real config with every check pointed at throwaway fixtures, plus the child
// process runner. Shared by run-checks.test.js (CLI contract) and run-checks-registry.test.js
// (registry lifecycle across runs). Not a *.test.js file, so `node --test tests/*.test.js` never
// runs it as a suite — same convention as helpers/git-repos.js.
//
// Built at runtime rather than committed under tests/fixtures/, because the paths are tmpdirs that
// do not exist until the test makes them: a static file could only ever name the operator's machine.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { soloRepo, trackedRepo } = require('./git-repos.js');

const BIN = path.join(__dirname, '..', '..', 'bin', 'run-checks.js');
const tmp = t => fs.mkdtempSync(path.join(os.tmpdir(), `hh-rc-${t}-`));

// Deliberately DIRTY: a clean repo raises no finding, and a repos check with no findings cannot
// demonstrate cross-leg scoping — the failure mode there is a finding being falsely cleared.
function dirtyTrackedRepo() {
  const repo = trackedRepo();
  fs.writeFileSync(path.join(repo, 'uncommitted.txt'), 'work not in any commit');
  return repo;
}

function miniBox() {
  const box = tmp('box');
  const state = path.join(box, 'state');
  const harness = soloRepo();                       // committed, no upstream ⇒ one guaranteed red
  const write = (rel, body) => {
    const p = path.join(harness, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  write('scripts/ok.js', 'process.exit(0);\n');
  write('skills/demo/SKILL.md', `---\ndescription: ${'d'.repeat(80)}\n---\n\n# demo\n`);
  // A thin description ⇒ one guaranteed skills-lint yellow. Written BEFORE the baseline promote
  // below, or manifest would also report it as drift and the two findings would be confounded.
  write('skills/thin/SKILL.md', '---\ndescription: too short\n---\n\n# thin\n');
  write('rules/keep.md', 'a rule that loads\n');
  write('rules/never-loads.md.staged', 'a rule that never loads\n');   // residue ⇒ second red
  write('memory/MEMORY.md', '# Memory Index\n- one entry\n');
  const beat = write('logs/beat.log', 'ran\n');
  const settings = write('settings.json', JSON.stringify({
    hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: `${process.execPath} ${path.join(harness, 'scripts/ok.js')}` }] }] },
  }));
  const plugins = write('plugins/installed_plugins.json', JSON.stringify({
    version: 2, plugins: { 'demo@market': [{ version: '1.0.0', scope: 'user' }] },
  }));
  const launchctl = path.join(box, 'launchctl');
  fs.writeFileSync(launchctl, '#!/bin/sh\nprintf "PID\\tStatus\\tLabel\\n-\\t0\\tcom.example.demo\\n"\n');
  fs.chmodSync(launchctl, 0o755);

  // A DRIFTING mirror pair for the session-only `two-homes` check. Deliberately OUTSIDE the harness
  // repo: files written inside it are untracked and would move harness-git's dirty count. Drifting
  // rather than identical because an empty/clean pair check proves nothing about the thing that
  // actually broke — a launchd run resolving a pair finding it never looked at.
  const truth = path.join(box, 'pack-truth.md');
  const copy = path.join(box, 'installed-copy.md');
  fs.writeFileSync(truth, 'authored in the pack\n');
  fs.writeFileSync(copy, 'a stale installed twin\n');
  const old = new Date(Date.now() - 9e6);
  fs.utimesSync(copy, old, old);                    // truth newer ⇒ yellow "copy stale vs truth"

  // A registry fixture for the session-only `registry-paths` check: one project row at an existing
  // path (the harness repo). roots:[] so it never walks the tmpdir, orcaData omitted — a clean
  // inspected:1/findings:0 that keeps the session-leg integration green without adding noise.
  const registryMd = path.join(box, 'REGISTRY.md');
  fs.writeFileSync(registryMd, [
    '## Projects', '', '| Project | Path | Status | Description |', '|---|---|---|---|',
    `| harness | ${harness} | Active | fixture |`, '', '## Scope', '',
  ].join('\n'));

  const manifest = require('../../checks/manifest.js');
  const baseline = path.join(box, 'manifest.sha256');
  manifest.promote(manifest.globEntries({ manifestRoot: harness, manifestGlobs: ['scripts', 'skills'] }).entries, baseline);

  const config = {
    harnessRepo: harness,
    manifestRoot: harness, manifestGlobs: ['scripts', 'skills'], baselineFile: baseline,
    mirrorPairs: [{ name: 'demo', truth, copy }],
    settingsFile: settings, smokeExec: [], installedPluginsFile: plugins, interpreterPaths: [process.execPath],
    residueRoot: harness, skillsRoot: path.join(harness, 'skills'), memoryFile: path.join(harness, 'memory/MEMORY.md'),
    skillDirAllowlist: [],
    launchctlBin: launchctl, launchctlTimeoutMs: 5000, heartbeats: [{ file: beat, maxAgeHours: 192 }],
    repos: [{ path: dirtyTrackedRepo(), priority: 1 }],
    registryPaths: { registryFile: registryMd, roots: [], ignoreDirs: [] },
    dirtyExempt: ['rules/generated-example.md'],
  };
  const configFile = path.join(box, 'mini-config.json');
  fs.writeFileSync(configFile, JSON.stringify(config, null, 1));
  // `pair` and `thinSkill` are exposed so a test can REPAIR the defect between two runs. That is the
  // only way to test leg scoping honestly: a fixture readable on every leg re-raises its finding on
  // both, so "nothing was resolved" holds no matter which roster the check is on, and the test passes
  // under its own reversion. Repairing first makes the launchd run find nothing, which is exactly the
  // condition under which an on-roster check would WRONGLY resolve the row.
  return { box, state, harness, configFile, pair: { truth, copy }, thinSkill: path.join(harness, 'skills/thin/SKILL.md') };
}

// HH_STATE is what keeps this suite out of the operator's real state/registry.jsonl — without it the
// idempotency assertions would depend on whatever the last live run happened to leave behind.
function run(args, env, box) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HH_CONFIG: box.configFile, HH_STATE: box.state, ...env },
  });
}

// Registry rows and the report's state-change section — the two things every lifecycle test reads.
const rows = box => fs.readFileSync(path.join(box.state, 'registry.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map(JSON.parse);
const reportFor = (box, leg, date) => fs.readFileSync(path.join(box.state, 'pending-mirror', `${date}-${leg}.md`), 'utf8');
const changeSection = (box, leg, date) => reportFor(box, leg, date)
  .split('## State changes since the last run')[1].split('\n##')[0];

module.exports = { BIN, tmp, miniBox, run, rows, reportFor, changeSection };
