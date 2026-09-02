const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const registryPaths = require('../checks/registry-paths.js');
const { parseRegistry, probePath } = registryPaths;

// Unit-level, in throwaway mkdtemp sandboxes (tests/aliases.test.js convention): a pure per-surface
// exercise of the three ways a registry lies, plus the section-scoped table parser and the
// three-state path probe that keeps a permission-denied ~/Library from reading as a false absence.

const tmp = t => fs.mkdtempSync(path.join(os.tmpdir(), `hh-reg-${t}-`));
const gitDir = d => { fs.mkdirSync(path.join(d, '.git'), { recursive: true }); return d; };

test('parseRegistry: scoped to ## Projects, joins relative to root, expands ~, ignores other tables', () => {
  const md = [
    '# CLAUDE.md', '', '## Projects', '',
    '| Project | Path | Status | Description |', '|---|---|---|---|',
    '| Alpha | alpha/ | Active | relative |',
    '| Beta | `~/beta-abs` | Active | tilde-absolute |', '',
    '### Projects outside the workspace — ~/src/', '',
    '| Project | Path | Status | Description |', '|---|---|---|---|',
    '| Gamma | `~/src/gamma/` | Active | absolute in subsection |', '',
    '## Reference Docs', '',
    '| Topic | Doc |', '|---|---|',
    '| X | docs/must-not-parse.md |', '',
  ].join('\n');
  const rows = parseRegistry(md, '/ws');
  assert.deepEqual(rows.map(r => r.name), ['Alpha', 'Beta', 'Gamma'], 'exactly the two project tables, no Reference Docs row');
  assert.equal(rows[0].path, path.join('/ws', 'alpha'), 'relative path joins the workspace root');
  assert.equal(rows[1].path, path.join(os.homedir(), 'beta-abs'), 'a ~ path expands to home');
  assert.equal(rows[2].path, path.join(os.homedir(), 'src', 'gamma'), 'the ### subsection is inside the section, trailing slash trimmed');
  assert.equal(parseRegistry('no heading here', '/ws').length, 0, 'no ## Projects heading ⇒ no rows');
});

test('probePath returns three states — present, absent, and blind (never a false absence)', () => {
  const box = tmp('probe');
  assert.equal(probePath(path.join(box, 'nope')), 'absent');
  assert.equal(probePath(box), 'present');
  assert.equal(probePath(''), 'absent');
  // A path we are FORBIDDEN to stat must read blind, not absent (the fs.existsSync trap). Reproduced
  // with a mode-000 parent, exactly as tests/closeout-blind.test.js proves it for Tier-2.
  const locked = path.join(box, 'locked'); fs.mkdirSync(locked);
  const child = path.join(locked, 'target'); fs.writeFileSync(child, 'x');
  fs.chmodSync(locked, 0o000);
  try {
    const state = probePath(child);
    // Some CI/root contexts ignore mode bits; only assert the discrimination where the OS enforces it.
    if (state !== 'present') assert.equal(state, 'blind', 'a permission-denied stat is blind, never absent');
  } finally { fs.chmodSync(locked, 0o755); }
});

test('surface 1 — a registry row whose path is gone is RED', () => {
  const ws = tmp('ws');
  gitDir(path.join(ws, 'present'));
  fs.writeFileSync(path.join(ws, 'CLAUDE.md'), [
    '## Projects', '', '| Project | Path | Status | Description |', '|---|---|---|---|',
    '| Present | present/ | Active | here |', '| Gone | gone/ | Active | moved away |', '', '## Scope', '',
  ].join('\n'));
  const r = registryPaths({ registryPaths: { registryFile: path.join(ws, 'CLAUDE.md'), roots: [], ignoreDirs: [] } });
  const reds = r.findings.filter(f => f.severity === 'red');
  assert.equal(reds.length, 1, JSON.stringify(r.findings));
  assert.match(reds[0].symptom, /"Gone" points at a path that does not exist/);
  assert.equal(reds[0].path, path.join(ws, 'gone'));
  assert.ok(r.inspected >= 2, 'both rows were inspected');
});

test('surface 2 — a git repo on disk with no row is YELLOW, and a registered one is not', () => {
  const ws = tmp('ws');
  gitDir(path.join(ws, 'registered'));
  gitDir(path.join(ws, 'stranger'));
  fs.mkdirSync(path.join(ws, 'not-a-repo'));           // a plain dir must never be flagged
  fs.writeFileSync(path.join(ws, 'CLAUDE.md'), [
    '## Projects', '', '| Project | Path | Status | Description |', '|---|---|---|---|',
    '| Registered | registered/ | Active | rowed |', '', '## Scope', '',
  ].join('\n'));
  const r = registryPaths({ registryPaths: { registryFile: path.join(ws, 'CLAUDE.md'), roots: [ws], ignoreDirs: [] } });
  const yellows = r.findings.filter(f => f.severity === 'yellow');
  assert.equal(yellows.length, 1, JSON.stringify(r.findings));
  assert.equal(yellows[0].path, path.join(ws, 'stranger'));
  assert.match(yellows[0].symptom, /in no registry row/);
});

test('surface 2 — ignoreDirs matches exact names and prefixes (.wt-)', () => {
  const ws = tmp('ws');
  gitDir(path.join(ws, '.wt-feature'));                // a worktree dir, prefix-ignored
  gitDir(path.join(ws, 'node_modules'));               // exact-ignored
  fs.writeFileSync(path.join(ws, 'CLAUDE.md'),
    '## Projects\n\n| Project | Path |\n|---|---|\n| Nothing | nothing/ |\n\n## Scope\n');
  // registryFile has a live row so the check is not inert; that row's path is absent ⇒ one red, but
  // NO yellow, because both on-disk repos are ignored.
  const r = registryPaths({ registryPaths: { registryFile: path.join(ws, 'CLAUDE.md'), roots: [ws], ignoreDirs: ['node_modules', '.wt-'] } });
  assert.equal(r.findings.filter(f => f.severity === 'yellow').length, 0, JSON.stringify(r.findings));
});

test('surface 3 — a project-store entry at a vanished path is YELLOW; a live one is silent', () => {
  const ws = tmp('ws');
  gitDir(path.join(ws, 'live'));
  fs.writeFileSync(path.join(ws, 'CLAUDE.md'),
    '## Projects\n\n| Project | Path |\n|---|---|\n| Live | live/ |\n\n## Scope\n');
  const store = path.join(ws, 'orchestrator-data.json');
  fs.writeFileSync(store, JSON.stringify({ repos: [
    { path: path.join(ws, 'live'), displayName: 'Live' },
    { path: path.join(ws, 'ghost'), displayName: 'Ghost' },
  ] }));
  const r = registryPaths({ registryPaths: { registryFile: path.join(ws, 'CLAUDE.md'), roots: [], orcaData: store, ignoreDirs: [] } });
  const yellows = r.findings.filter(f => f.severity === 'yellow');
  assert.equal(yellows.length, 1, JSON.stringify(r.findings));
  assert.equal(yellows[0].path, path.join(ws, 'ghost'));
  assert.equal(yellows[0].label, 'Ghost', 'displayName rides as a non-hashed field, never inside the symptom');
  assert.match(yellows[0].symptom, /sidebar entry dangles/);
  // A missing store file is silence, not a finding (the store simply not installed).
  const r2 = registryPaths({ registryPaths: { registryFile: path.join(ws, 'CLAUDE.md'), roots: [], orcaData: path.join(ws, 'no-store.json') } });
  assert.equal(r2.findings.length, 0, 'unreadable store data is not this check\'s business');
});

test('an inert config yields inspected 1 and a yellow, never a vacuous-pass red', () => {
  const r = registryPaths({});
  assert.equal(r.inspected, 1);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'yellow');
  assert.match(r.findings[0].symptom, /no registryFile configured/);
});
