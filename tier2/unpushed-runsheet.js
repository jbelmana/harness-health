#!/usr/bin/env node
'use strict';
// unpushed-runsheet — M1's sweep half, READ-ONLY by charter.
//
// The closeout-truth baseline found 9 SUSPECT claims and every one was the same defect: work
// committed locally that never left the machine. This tool enumerates that defect class across
// the sentinel's repo roster and emits a RUN-SHEET — a per-repo table the operator ticks before
// anyone pushes anything. Pushes happen only after a per-repo approval, and org-owned repos are
// decided one at a time. Therefore: this tool NEVER pushes, fetches, or mutates — `git log` and
// `git status` reads only.
//
// Roster = the config repos[] + the harness repo (~/.claude) + this repo itself. Runs from a
// TERMINAL (TCC: a roster under a protected root wedges a launchd read — this tool
// is deliberately not scheduled).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, resolveConfigFile } = require('../lib/config.js');

const GIT = '/usr/bin/git';
const GIT_TIMEOUT = 10000;
const SAMPLE_CAP = 6; // commits shown per repo; the count is the signal, the list is orientation

function git(repo, args) {
  try {
    return execFileSync(GIT, ['-C', repo, ...args], {
      encoding: 'utf8', timeout: GIT_TIMEOUT, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' },
    }).trim();
  } catch { return null; }
}

function surveyRepo(name, repoPath, orgOwned) {
  if (!fs.existsSync(repoPath)) return { name, missing: true };
  const branch = git(repoPath, ['branch', '--show-current']);
  if (branch === null) return { name, missing: true };
  const dirty = (git(repoPath, ['status', '--porcelain']) || '').split('\n').filter(Boolean).length;
  // All local commits reachable from any local branch but from NO remote ref — the whole
  // unpushed surface, not just the checked-out branch's ahead count.
  const unpushedRaw = git(repoPath, ['log', '--branches', '--not', '--remotes', '--oneline']) || '';
  const unpushed = unpushedRaw.split('\n').filter(Boolean);
  // Branches with no upstream at all (a push -u candidate, and repos.js's known blind spot —
  // see the expectUpstream:false note in the config: that repo's unpushed count is UNMEASURED).
  const noUpstream = (git(repoPath, ['for-each-ref', '--format=%(refname:short) %(upstream:short)', 'refs/heads']) || '')
    .split('\n').filter(Boolean).filter(l => !l.includes(' ')).map(l => l.trim());
  const suggested = unpushed.length === 0 ? '—'
    : orgOwned ? 'REVIEW — org-owned, per-item approval'
      : noUpstream.includes(branch) ? `push -u origin ${branch}`
        : `push (${branch})`;
  return {
    name, branch: branch || '(detached)', dirty, unpushed: unpushed.length,
    sample: unpushed.slice(0, SAMPLE_CAP).map(l => l.slice(0, 60)), noUpstream, suggested,
  };
}

function main() {
  const cfg = loadConfig(resolveConfigFile(path.join(__dirname, '..'), process.env.HH_CONFIG));
  const roster = [
    ...(cfg.repos || []).map(r => ({ name: r.name, path: r.path })),
    { name: 'claude-global (~/.claude)', path: cfg.harnessRepo || path.join(os.homedir(), '.claude') },
    { name: 'harness-health (self)', path: path.join(__dirname, '..') },
  ];
  // Org-owned = pushes land on a SHARED org remote rather than a personal one. Every row is routed
  // to the operator regardless; these are flagged so the run-sheet reader sees the elevated blast
  // radius before ticking. Names come from config (`orgOwnedRepos`) and match repos[].name exactly —
  // a hard-coded roster here would drift from the one the sweep actually walks, and a substring
  // match would quietly promote `example-app-archive` into the same approval class as `example-app`.
  const orgOwned = new Set(Array.isArray(cfg.orgOwnedRepos) ? cfg.orgOwnedRepos.filter(n => typeof n === 'string') : []);
  const rows = roster.map(r => surveyRepo(r.name, r.path, orgOwned.has(r.name)));

  const L = [];
  L.push(`# unpushed-commit run-sheet — ${new Date().toISOString().slice(0, 10)}`);
  L.push('');
  const hot = rows.filter(r => !r.missing && r.unpushed > 0);
  L.push(`${hot.length} of ${rows.length} repos hold unpushed commits. Tick a row to authorize its`);
  L.push('push; org-owned rows are decided individually. Nothing here pushed anything.');
  L.push('');
  L.push('| ✓ | Repo | Branch | Unpushed | Dirty | No-upstream branches | Suggested |');
  L.push('|---|---|---|---|---|---|---|');
  for (const r of rows.sort((a, b) => (b.unpushed || 0) - (a.unpushed || 0))) {
    if (r.missing) { L.push(`| — | ${r.name} | (missing) | — | — | — | — |`); continue; }
    L.push(`| [ ] | ${r.name} | ${r.branch} | **${r.unpushed}** | ${r.dirty} | ${r.noUpstream.join(', ') || '—'} | ${r.suggested} |`);
  }
  L.push('');
  for (const r of hot) {
    L.push(`**${r.name}** (${r.unpushed}):`);
    for (const s of r.sample) L.push(`- \`${s}\``);
    if (r.unpushed > r.sample.length) L.push(`- … and ${r.unpushed - r.sample.length} more`);
    L.push('');
  }
  const outDir = path.join(__dirname, '..', 'state', 'pending-mirror');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${new Date().toISOString().slice(0, 10)}-unpushed-runsheet.md`);
  fs.writeFileSync(outPath, L.join('\n') + '\n');
  const total = hot.reduce((s, r) => s + r.unpushed, 0);
  process.stdout.write(`unpushed-runsheet: ${total} unpushed commits across ${hot.length}/${rows.length} repos -> ${outPath}\n`);
}

main();
