'use strict';
// Multi-repo sweep: for every repo the operator declared worth watching, is the work IN a commit,
// has the commit LEFT this machine, and is the worktree registry still telling the truth.
//
// Every subprocess is execFileSync with an ARGV ARRAY and a hard timeout. Repo paths come from
// config and routinely contain spaces ("~/src/example app"); a shell string would either break on
// them or, worse, execute them. A timeout because `git status` on a repo whose network mount has
// gone away blocks forever, and a sentinel that hangs is a sentinel that never reports.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const GIT_TIMEOUT = 10000;
// Matches harness-git.js exactly: unpushed work is yellow, and a pile of it is red because the
// only copy of six commits living on one laptop is the failure this sentinel exists to prevent.
const AHEAD_RED = 5;
const WT_PREFIX = '.wt-';
const WT_DIR = '.worktrees';
// Priority is an ordering hint only — it NEVER changes a severity. Numbers sort ascending
// (1 = watch this first); the string forms exist because a config is written by a human.
const RANKS = { critical: 0, high: 1, medium: 2, normal: 2, low: 3 };

// LC_ALL=C so a locale can never reshape the output this module parses or the stderr wordings
// NO_UPSTREAM matches below: git translates its messages, and a translated "no upstream configured"
// would fall out of answeredNoUpstream() and be reported as a probe failure instead of an answer.
// (fleet.js pins launchctl's columns the same way.)
function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout: GIT_TIMEOUT, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LC_ALL: 'C' },
  });
}
// git puts the actionable text on STDERR; e.message is only "Command failed: git -C …", which
// names the probe and explains nothing (hooks.js detail() learned the same lesson).
function firstLine(e) {
  const lines = String((e && e.stderr) || (e && e.message) || e).split('\n').map(s => s.trim()).filter(Boolean);
  return lines.find(l => /^fatal|^error|Error/i.test(l)) || lines[0] || 'unknown failure';
}
// code==='ETIMEDOUT' is the only reliable timeout marker, so it is tested FIRST, always (hooks.js).
function timedOut(e) { return !!(e && (e.code === 'ETIMEDOUT' || e.killed)); }
// A timed-out probe must never be described as a repo defect: "not a git repo" sends the operator
// to fix a repo that is fine, when the real cause is a hung mount or a busy index (wrong-fix class).
function detail(e) { return timedOut(e) ? `git probe timed out after ${GIT_TIMEOUT}ms` : firstLine(e); }
function rank(priority) {
  if (typeof priority === 'number' && Number.isFinite(priority)) return priority;
  if (typeof priority === 'string' && priority.toLowerCase() in RANKS) return RANKS[priority.toLowerCase()];
  return Number.POSITIVE_INFINITY; // undeclared priority sorts last, never first
}
// macOS: /var and /tmp are symlinks into /private, so a config path and git's own output for the
// SAME directory are different strings. Every path comparison here goes through realpath first.
function real(p) { try { return fs.realpathSync(p); } catch { return p; } }

// SEVERITY POLICY, applied uniformly across all three probes: red is for STRUCTURAL facts that
// will still be true tomorrow (path gone, not a repo, inside another repo, no upstream when one is
// expected, a pile of unpushed commits). A subprocess that merely FAILED is yellow, whatever the
// probe — a transient `index.lock` from a concurrent agent is routine on this machine, and letting
// one probe escalate it to red made the whole check FAIL for a condition that clears itself.
//
// Uncommitted paths. Reported as a bare count, not a file list: unlike the harness repo (one repo,
// where each dirty file is actionable), this sweep covers every active project, and a working tree
// mid-feature would flood the notifier with dozens of lines that are all one fact.
//
// COUNTS RIDE AS NON-HASHED FIELDS, never inside the symptom. lib/registry.js keys finding identity
// on sha256(`path|symptom`), so "2 uncommitted paths" and "3 uncommitted paths" are two ids for one
// unfixed defect: the notifier re-announces the repo on every edit AND writes a false `resolved`
// line for the previous count. Same churn class runtime.js's `pinCount` and harness-git.js's
// `ahead` were fixed for; `count`, `ahead`, `registered` and `disk` are the fields here.
function dirtyProbe(repo, out) {
  try {
    const n = git(repo, ['status', '--porcelain']).split('\n').filter(Boolean).length;
    if (n > 0) out.push({ severity: 'yellow', path: repo, symptom: 'uncommitted paths — work not captured in any commit', count: n });
  } catch (e) {
    out.push({ severity: 'yellow', path: repo, symptom: `dirty-tree probe failed — ${detail(e)}` });
  }
}

// git ANSWERING "there is no upstream" and the probe FAILING both exit 128, and conflating them
// makes the check state, in red, that a repo's work cannot leave the machine — on the strength of a
// busy index or a hung mount. These are the four stderr lines git emits when it genuinely answered
// (measured, git 2.x): no remote-tracking branch, detached HEAD, unborn branch, and a branch that
// exists locally but was never pushed. Anything else is the probe failing, not git answering.
const NO_UPSTREAM = /no upstream configured|does not point to a branch|no such branch|unknown revision or path not in the working tree|ambiguous argument '@\{u\}'/;
function answeredNoUpstream(e) {
  return !timedOut(e) && e && e.status === 128 && NO_UPSTREAM.test(String(e.stderr || ''));
}

// DETACHED HEAD, asked DIRECTLY rather than inferred. `@{u}` fails identically for "this branch has
// no upstream" and "HEAD is not on a branch at all" — both land in NO_UPSTREAM above — but they are
// different repo states with different fixes, and only the second one is something an operator does
// ON PURPOSE (a pinned submodule-style checkout, a bisect parked mid-session, a release tag kept
// checked out). `symbolic-ref -q HEAD` prints `refs/heads/<branch>` and exits 0 on any branch,
// INCLUDING an unborn one, and exits 1 silently when HEAD is detached.
//
// A TIMEOUT is not an answer. Without that guard a hung mount would look like a detached HEAD and
// `detachedOk` would silence a repo whose state is simply unknown — turning an escape hatch into a
// blindfold. Asked only on the failure path, and only for a row that opted in, so a healthy repo
// pays no extra subprocess.
function detachedHead(repo) {
  try { git(repo, ['symbolic-ref', '-q', 'HEAD']); return false; } catch (e) { return !timedOut(e); }
}

// Ahead-of-upstream, and the absence of an upstream at all. `rev-list @{u}..HEAD` throws for BOTH
// "no upstream" and "unborn HEAD", so the no-upstream case is distinguished by asking git directly
// rather than by inferring it from a failure — an empty repo is not an un-backed-up one.
function upstreamProbe(repo, row, out) {
  try { git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']); } catch (e) {
    if (!answeredNoUpstream(e)) {
      // Unknown state, reported as unknown state. Yellow, because the machine misbehaved — not
      // the repo — and the operator's fix is to look at the machine, not at the repo's remotes.
      out.push({ severity: 'yellow', path: repo, symptom: `upstream probe failed — ${detail(e)}` });
      return;
    }
    // `detachedOk: true` is the narrow escape hatch for a repo that is detached ON PURPOSE, which
    // otherwise sits at a permanent, unfixable red (progress.md T8: "detached-HEAD row = permanent
    // red"). Narrow on both axes: it is opt-in per row like `expectUpstream: false`, and it only
    // suppresses when the repo is ACTUALLY detached — a row carrying the key while sitting on a
    // branch with no upstream still reds, because that is a different defect with a one-command fix.
    //
    // The `expectUpstream !== false` branch below keeps its symptom BYTE-IDENTICAL. lib/registry.js
    // keys identity on sha256(`path|symptom`), and this exact string is open on the live registry
    // today; a detached-specific reword would resolve that row and re-announce it as new.
    if (row.detachedOk === true && detachedHead(repo)) return;
    // expectUpstream defaults to TRUE: `!== false` means only an explicit opt-out silences this.
    // `if (row.expectUpstream)` would silently exempt every row that simply forgot the key —
    // the sentinel would go quiet on exactly the repos nobody has thought about.
    if (row.expectUpstream !== false) {
      out.push({ severity: 'red', path: repo, symptom: 'no upstream configured — this work cannot leave this machine' });
    }
    return;
  }
  try {
    const ahead = Number(git(repo, ['rev-list', '--count', '@{u}..HEAD']).trim());
    if (ahead > 0) {
      out.push({
        severity: ahead > AHEAD_RED ? 'red' : 'yellow',
        path: repo,
        symptom: 'unpushed commits — this work exists only on this machine',
        ahead,
      });
    }
  } catch (e) {
    out.push({ severity: 'yellow', path: repo, symptom: `unpushed-commit probe failed — ${detail(e)}` });
  }
}

// A registered worktree is only comparable to disk if it FOLLOWS THE CONVENTION: `<repo>/.wt-x` or
// `<repo>/.worktrees/x`. Agents create worktrees in /private/tmp all the time; those have no
// on-disk counterpart under the repo and, counted, would fire a permanent phantom mismatch.
function conventional(repoReal, wtPath) {
  const rel = path.relative(repoReal, real(wtPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const seg = rel.split(path.sep);
  if (seg.length === 1) return seg[0].startsWith(WT_PREFIX);
  return seg.length === 2 && seg[0] === WT_DIR;
}

function registeredWorktrees(repo) {
  const repoReal = real(repo);
  const paths = git(repo, ['worktree', 'list', '--porcelain'])
    .split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice('worktree '.length).trim());
  return paths.slice(1).filter(p => conventional(repoReal, p)).length; // slice(1): the main worktree
}

// This repo's worktree admin dir: `<git-common-dir>/worktrees`. --git-common-dir is used, not
// --git-dir, so the answer is the same whether the probe runs from a repo or one of its worktrees.
// The realpath is taken on the COMMON DIR, not on the joined path: `worktrees/` is deleted when the
// last entry is pruned, and realpath of a non-existent path falls back to its input unresolved —
// which on macOS (where os.tmpdir() and /var are symlinks into /private) leaves the root logical
// while git writes `gitdir:` physically, and the orphan direction stops matching entirely.
function worktreesRoot(repo) {
  const common = path.resolve(repo, git(repo, ['rev-parse', '--git-common-dir']).trim());
  return path.join(real(common), 'worktrees');
}

// OWNERSHIP TEST — the on-disk mirror of conventional(). A `.wt-*` directory is only OUR worktree
// if its `.git` file points back into THIS repo's worktrees admin dir. Measured on example-app: 17 `.wt-*`
// dirs sit at the repo root, and every one is a worktree of the NESTED example-svc/-ui repos
// (`gitdir: …/example-svc/.git/worktrees/…`), so a name-only count reported a permanent, unfixable
// "0 registered vs 17 on disk". Also excludes a plain directory somebody happened to name
// `.wt-scratch` (no `.git` file at all) and a nested clone (`.git` is a DIRECTORY ⇒ read fails).
function ownedWorktree(dir, wtRoot) {
  let txt;
  try { txt = fs.readFileSync(path.join(dir, '.git'), 'utf8'); } catch { return false; }
  const m = /^gitdir:\s*(.+)$/m.exec(txt);
  if (!m) return false;
  // Both spellings of both sides. The `gitdir:` line may be relative (resolved against the checkout)
  // or absolute, and either side may be logical or physical depending on whether the admin dir still
  // exists to resolve — a caller-supplied root is not guaranteed to be normalised at all.
  const target = path.resolve(dir, m[1].trim());
  const roots = [wtRoot, real(wtRoot)];
  const targets = [target, real(target)];
  return roots.some(r => targets.some(t => under(r, t)));
}
function under(root, target) {
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Directories only. A Finder-dropped `.DS_Store` in `.worktrees/` is not a checkout, and counting
// it inflates M into a mismatch nobody can act on (the manifest.js JUNK lesson).
function onDiskWorktrees(repo, wtRoot) {
  let n = 0;
  const owned = (dir, name) => ownedWorktree(path.join(dir, name), wtRoot);
  for (const ent of safeDir(repo)) if (ent.isDirectory() && ent.name.startsWith(WT_PREFIX) && owned(repo, ent.name)) n++;
  const nested = path.join(repo, WT_DIR);
  for (const ent of safeDir(nested)) if (ent.isDirectory() && owned(nested, ent.name)) n++;
  return n;
}
function safeDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function worktreeProbe(repo, out) {
  try {
    const registered = registeredWorktrees(repo);
    const disk = onDiskWorktrees(repo, worktreesRoot(repo));
    // Both directions are real defects: registered>disk means `git worktree prune` was never run
    // and branches look checked out that are not; disk>registered means an orphan checkout is
    // holding work no `git worktree list` will ever show the operator.
    if (registered !== disk) {
      out.push({
        severity: 'yellow', path: repo,
        symptom: 'registered worktrees do not match the checkouts on disk — stale checkouts',
        registered, disk,
      });
    }
  } catch (e) {
    out.push({ severity: 'yellow', path: repo, symptom: `worktree probe failed — ${detail(e)}` });
  }
}

// One repo, one probe budget. `inspected` counts PROBES, not findings: a clean repo inspected
// three things and found nothing, which is exactly the state runCheck() must not read as vacuous.
function sweepRepo(row) {
  const out = [];
  const repo = row && row.path;
  if (!repo || typeof repo !== 'string') {
    return { inspected: 1, findings: [{ severity: 'red', path: String(repo), symptom: 'repo row has no path — config defect, this repo is watched by nothing' }] };
  }
  if (!fs.existsSync(repo)) {
    return { inspected: 1, findings: [{ severity: 'red', path: repo, symptom: 'configured repo missing on disk — nothing here is being backed up' }] };
  }
  // Distinct from missing on purpose: a path that exists but is not a repo is usually a MOVED
  // repo or a half-finished clone, and the fix is not the same as for a path that vanished.
  let top;
  try { top = git(repo, ['rev-parse', '--show-toplevel']).trim(); } catch (e) {
    // A timeout here is NOT evidence about the repo — it is evidence about the machine. Reporting
    // it as "not a git repo" points the operator at the wrong fix entirely.
    if (timedOut(e)) {
      return { inspected: 1, findings: [{ severity: 'yellow', path: repo, symptom: `git probe timed out after ${GIT_TIMEOUT}ms — repo state unknown this run` }] };
    }
    return { inspected: 1, findings: [{ severity: 'red', path: repo, symptom: `path exists but is not a git repo — ${firstLine(e)}` }] };
  }
  // Misattribution guard. Every git probe here succeeds from ANY subdirectory of a repo and
  // silently answers for the ANCESTOR: a row pointing at `~/Desktop/projects/example-api` when
  // that is a subdir of the workspace repo would report workspace's dirty count and unpushed
  // commits under example-api's name — a confident, precisely wrong number, which is worse than
  // no number. Compared through realpath because /var and /tmp are symlinks on macOS.
  if (real(top) !== real(repo)) {
    return { inspected: 1, findings: [{ severity: 'red', path: repo, symptom: `path is inside repo ${top}, not a repo root — every probe would report that repo's state under this name` }] };
  }
  dirtyProbe(repo, out);
  upstreamProbe(repo, row, out);
  worktreeProbe(repo, out);
  return { inspected: 3, findings: out };
}

// Synchronous by contract: runCheck() reads out.inspected directly (lib/contract.js).
// An empty `repos` list yields inspected=0 and the contract FAILs it — deliberately. A sweep with
// nothing to sweep is a misconfiguration, and reporting it green is the lie this repo prevents.
function check(config) {
  const cfg = config || {};
  const rows = Array.isArray(cfg.repos) ? cfg.repos : [];
  const findings = [];
  let inspected = 0;
  for (const row of rows) {
    const r = sweepRepo(row);
    inspected += r.inspected;
    // `priority` rides along as a non-hashed field (the runtime.js pinCount pattern): the registry
    // keys finding identity on `path|symptom` only, so this can never churn a finding id.
    for (const f of r.findings) findings.push({ ...f, priority: (row && row.priority) });
  }
  // Stable sort: highest-priority repo first, original order preserved within a priority.
  return { inspected, findings: findings.sort((a, b) => rank(a.priority) - rank(b.priority)) };
}

module.exports = check;
module.exports.check = check;
module.exports.conventional = conventional;
module.exports.ownedWorktree = ownedWorktree;
module.exports.worktreesRoot = worktreesRoot;
module.exports.onDiskWorktrees = onDiskWorktrees;
module.exports.timedOut = timedOut;
module.exports.answeredNoUpstream = answeredNoUpstream;
module.exports.detachedHead = detachedHead;
module.exports.rank = rank;
module.exports.AHEAD_RED = AHEAD_RED;
