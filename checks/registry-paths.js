'use strict';
// registry-paths — the workspace project registry must match disk, in BOTH directions.
//
// WHY THIS EXISTS: a project was relocated between two roots — one convenient for interactive work,
// one readable by launchd, which is the whole reason a two-root layout exists on macOS in the first
// place (TCC denies a launchd job every read under some home directories). Nothing followed the
// move. The registry row, the external project-manager entry and the agent's own per-project state
// directory all kept pointing at a path that no longer existed, and NOTHING noticed for over a week,
// because every consumer keys on the folder's ABSOLUTE PATH and none of them follows a rename. It
// surfaced only when a human asked "what happened to that project?". This check is the probe that
// would have said it on day one.
//
// Three surfaces, because a registry lies in three ways:
//   1. row -> disk : a declared project whose path is gone. RED — the registry that loads into
//      every session now states a false premise.
//   2. disk -> row : a git repo on disk that no registry row mentions. YELLOW — a new checkout is
//      an expected-transient state, so this must not page; but a repo invisible to every workspace
//      sweep is a real gap worth surfacing.
//   3. store -> disk : an externally-registered repo whose path is gone. YELLOW — local to that
//      tool, no backup risk, but the same defect class.
//
// SESSION-LEG ONLY. Surfaces 1 and 2 walk the configured roots, and a launchd readdir() BLOCKS
// FOREVER under TCC on any root the job has no grant for (bin/run-checks.js §MEASURED). A session
// inherits the operator's TCC context and reads them fine, so this check lives beside
// repos/two-homes/skills-lint on the session roster and never runs under launchd. That placement
// also moots whether launchd could read the external project store under ~/Library.
const fs = require('node:fs');
const path = require('node:path');
// Reused, never re-implemented: the markdown holds literal `~/src/...` text (config values are
// already tilde-expanded by lib/config.js before the check sees them, but file CONTENT is not).
const { expandTilde } = require('../lib/config.js');

function finding(severity, p, symptom, extra) { return { severity, path: p, symptom, ...extra }; }

// fs.existsSync() ANSWERS A QUESTION IT CANNOT ANSWER: false for a path we are forbidden to look at
// exactly as for one that is gone. So the probe returns THREE states — the same discipline Tier-2's
// closeout-verify.js probePath enforces. EPERM is TCC's refusal on macOS, EACCES the POSIX one;
// both mean "not allowed to look", not "absent". Anything else (ENOENT/ENOTDIR/ELOOP) is a real
// absence. A `blind` row is reported yellow, never counted as a healthy present nor a false red.
function probePath(p) {
  if (!p) return 'absent';
  try { fs.statSync(p); return 'present'; } catch (e) {
    const code = e && e.code;
    return (code === 'EPERM' || code === 'EACCES') ? 'blind' : 'absent';
  }
}

// macOS: /var and /tmp are symlinks into /private, so a config path and a readdir path for the SAME
// directory are different strings. Every set-membership comparison goes through realpath (repos.js).
function real(p) { try { return fs.realpathSync(p); } catch { return p; } }
function safeDir(dir) { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } }
function isGitRepo(dir) { return probePath(path.join(dir, '.git')) === 'present'; }

// Parse the two project tables under `## Projects` in the registry file. Scoped to that
// section (its `### Projects outside the workspace` subsection is INCLUDED — `^##\s` stops at the
// next H2, `## Scope`, and `###` is not an H2), so the file's other tables (Reference Docs, Seed
// Packs) are never mistaken for projects. A row's path is joined to the workspace root when
// relative (`example-app/`) and tilde-expanded when absolute (`~/src/example-api/`). Exported pure.
function parseRegistry(text, workspaceRoot) {
  const lines = String(text).split('\n');
  const start = lines.findIndex(l => /^##\s+Projects\s*$/.test(l));
  if (start === -1) return [];
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s/.test(line)) break;                 // next H2 ends the Projects section
    if (!line.startsWith('|')) continue;           // prose, headings and blank lines are skipped
    const cells = line.split('|').slice(1, -1).map(c => c.trim());
    if (cells.length < 2) continue;
    const [name, rawCell] = cells;
    if (name.toLowerCase() === 'project' || rawCell.toLowerCase() === 'path') continue; // header row
    const cleaned = rawCell.replace(/`/g, '').trim().replace(/\/+$/, '');
    if (!cleaned || /^:?-+:?$/.test(cleaned)) continue;                                  // separator/empty
    const expanded = expandTilde(cleaned);
    const abs = path.isAbsolute(expanded) ? expanded : path.join(workspaceRoot, expanded);
    rows.push({ name, raw: cleaned, path: abs });
  }
  return rows;
}

// Surface 3, isolated so surfaces 1+2 never depend on that store being installed. A read/parse failure is
// silence, not a finding: the store being absent, or its schema having changed, is not this sentinel's business.
function orchestratorDangling(file, findings) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 0; }
  const repos = Array.isArray(data && data.repos) ? data.repos : [];
  let n = 0;
  for (const r of repos) {
    const p = r && r.path;
    if (!p) continue;
    n++;
    // Only `absent` dangles; `blind` (a ~/Library we cannot stat) is not a claim we can make.
    if (probePath(p) === 'absent') {
      findings.push(finding('yellow', p,
        'the project store has a registered repo at a path that no longer exists — its sidebar entry dangles until deleted and re-added',
        { label: r.displayName }));
    }
  }
  return n;
}

module.exports = function registryPaths(config) {
  const cfg = (config && config.registryPaths) || {};
  const registryFile = cfg.registryFile;
  const findings = [];
  let inspected = 0;

  let text = null;
  try { text = registryFile ? fs.readFileSync(registryFile, 'utf8') : null; } catch { text = null; }
  const rows = text ? parseRegistry(text, path.dirname(registryFile)) : [];
  // Said OUT LOUD on an inert config, never a silent green (lib/contract.js forbids the vacuous
  // pass anyway): a missing registry file or an unparseable table means this check polices nothing.
  if (!rows.length) {
    return { inspected: 1, findings: [finding('yellow', 'registry-paths', registryFile
      ? `registry file ${registryFile} is unreadable or has no project rows — this check is inert`
      : 'no registryFile configured — point it at the markdown file holding the project tables, or drop this check from the leg roster')] };
  }

  // Surface 1 — every declared row must resolve. `registered` collects the ones that do, for surface 2.
  const registered = new Set();
  for (const row of rows) {
    inspected++;
    const state = probePath(row.path);
    if (state === 'absent') {
      findings.push(finding('red', row.path,
        `registry row "${row.name}" points at a path that does not exist — moved or deleted, and the registry now lies to every session that loads it`));
    } else if (state === 'blind') {
      findings.push(finding('yellow', row.path,
        `registry row "${row.name}" is unreadable this run (permission) — existence unverified, not confirmed gone`));
    } else {
      registered.add(real(row.path));
    }
  }

  // Surface 2 — every top-level git repo under a watched root must have a row. Shallow by design:
  // nested repos (a repo inside another repo, .wt-* worktrees) are not rowed and must not be flagged.
  const roots = Array.isArray(cfg.roots) ? cfg.roots : [];
  const ignore = Array.isArray(cfg.ignoreDirs) ? cfg.ignoreDirs : [];
  const known = new Set((Array.isArray(cfg.knownUnregistered) ? cfg.knownUnregistered : []).map(real));
  for (const root of roots) {
    for (const ent of safeDir(root)) {
      if (!ent.isDirectory()) continue;
      if (ignore.some(g => ent.name === g || ent.name.startsWith(g))) continue;
      const dir = path.join(root, ent.name);
      if (!isGitRepo(dir)) continue;
      inspected++;
      const rp = real(dir);
      if (!registered.has(rp) && !known.has(rp)) {
        findings.push(finding('yellow', dir,
          'on-disk git repo is in no registry row — add it to the registry file tables or it is invisible to every workspace sweep'));
      }
    }
  }

  // Surface 3 — optional; contributes to `inspected` only when an orchestrator data path is configured.
  if (cfg.orcaData) inspected += orchestratorDangling(cfg.orcaData, findings);

  return { inspected, findings };
};

module.exports.parseRegistry = parseRegistry;
module.exports.probePath = probePath;
