'use strict';
// Claim verification against ground truth: local git history and the GitHub API via gh.
//
// VERDICT TAXONOMY — the hard-won part. A binary TRUE/FALSE lies here:
//   TRUE         — ground truth confirms the claim.
//   FALSE        — ground truth CONTRADICTS the claim (PR exists and is not merged). Red.
//   SUSPECT      — evidence leans against but has an innocent explanation (a SHA that exists
//                  locally but sits on no remote ref could be an unpushed lie — or a lane
//                  commit that was squash-merged under a different SHA). Yellow, human eye.
//   UNVERIFIABLE — we cannot cheaply reach ground truth (suite re-runs, deploys, unknown
//                  repos, exhausted gh budget). Recorded, excluded from the truth rate.
//   BLIND        — we were not ALLOWED to reach ground truth. The claim is untouched; the
//                  INSTRUMENT failed. Split out of UNVERIFIABLE when the weekly
//                  launchd run filed EVERY claim as "not a git repo" and exited PASS: the
//                  job's node has no Full Disk Access grant, so every ~/Desktop repo probed as
//                  absent. Red, and the operator's problem — never the close-out author's.
// Truth rate = TRUE / (TRUE + FALSE + SUSPECT). UNVERIFIABLE and BLIND are reported next to it
// because a high truth rate over 3 verifiable claims of 40 is not a high truth rate.
//
// Subprocesses follow the house rule (see checks/harness-git.js): execFileSync, ARGV ARRAY,
// hard timeout, never a shell string. git is pinned absolute — an attribution PATH shim can wrap
// bare `git` in interactive shells, and this tool runs from those.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const GIT = '/usr/bin/git';
const GIT_TIMEOUT = 8000;
const GH_TIMEOUT = 15000;
// Raised from a lower cap when the sibling fan-out landed. Measured on that run: the first
// fan-out run consumed all 40 and starved FOUR otherwise-verifiable claims into UNVERIFIABLE —
// the fix for a collapsed denominator was quietly re-collapsing it. Still an audit and not a
// crawler: 100 calls is ~2% of GitHub's 5000/hr authenticated budget and the run stays seconds.
const GH_BUDGET = 100;

// Sentinel for "this path exists but we may not look at it", distinct from null ("no repo here").
// A Symbol rather than a string so it can never be mistaken for a repo root by a downstream
// comparison, and it is deliberately never passed to repoSlug/candidateSlugs — verify() branches
// on it first.
const BLIND = Symbol('blind-path');

function run(cmd, args, timeout) {
  try {
    return { ok: true, out: execFileSync(cmd, args, {
      encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' },
    }) };
  } catch (e) {
    const msg = (e && e.stderr && String(e.stderr).trim()) || String((e && e.message) || e);
    return { ok: false, out: msg.split('\n')[0].slice(0, 200) };
  }
}

function makeVerifier(opts) {
  // Caches keyed by cwd / slug#n: the same PR is claimed by several close-outs of the same
  // phase, and every cache hit is a gh call that stays in budget.
  const roots = new Map();
  const slugs = new Map();
  const prCache = new Map();
  let ghCalls = 0;

  // SIBLING POOL — the configured repo list, never a filesystem walk. checks/repos.js already
  // proves the pattern: a workspace routinely NESTS repos (a product repo containing a service and
  // a UI repo), and discovering that by readdir would BLOCK FOREVER under launchd on a TCC-protected
  // root (bin/sentinel.sh §WATCHDOG). The config already registers every one of them, so the
  // pool costs one `git remote get-url` per repo and zero directory reads.
  //
  // SCOPED TO THE PROJECT TREE, not to every configured repo: relatedness is CONTAINMENT — P is a
  // candidate for R when one path contains the other. Deliberately narrow. Because a hit only
  // counts when it is UNIQUE, a wider pool does not find more, it finds more AMBIGUITY: a low
  // number like #12 exists in half the fleet, and every extra repo is also a gh call against a
  // finite budget. Known limitation, and the reason the ambiguous branch says so out loud:
  // sibling-of-sibling (a svc close-out citing a ui PR) is not covered — cite owner/repo#N.
  const repoPaths = (opts && opts.repoPaths) || [];
  const pools = new Map();
  function candidateSlugs(root) {
    if (!root) return [];
    if (pools.has(root)) return pools.get(root);
    const out = [...new Set(relatedRepoPaths(repoPaths, root).map(repoSlug).filter(Boolean))];
    pools.set(root, out);
    return out;
  }

  // Returns the repo root, null when there is no repo, or BLIND when the path is unreadable.
  // git is NEVER run on a blind path, and that is load-bearing rather than tidy: probePath
  // failing FAST is the only reason that launchd run finished at all. A `git -C` into
  // a TCC-protected ~/Desktop does not fail, it WEDGES (bin/closeout-truth-weekly.sh §WATCHDOG),
  // so letting blindness fall through to a subprocess would trade a dishonest PASS for a 180s
  // zombie killed at exit 124 — a worse bug wearing the fix's clothes.
  function gitRoot(cwd) {
    if (!cwd) return null;
    if (roots.has(cwd)) return roots.get(cwd);
    const state = probePath(cwd);
    let root = null;
    if (state === 'blind') root = BLIND;
    else if (state === 'present') {
      const r = run(GIT, ['-C', cwd, 'rev-parse', '--show-toplevel'], GIT_TIMEOUT);
      root = r.ok ? r.out.trim() : null;
    }
    roots.set(cwd, root);
    return root;
  }

  function repoSlug(root) {
    if (!root) return null;
    if (slugs.has(root)) return slugs.get(root);
    const r = run(GIT, ['-C', root, 'remote', 'get-url', 'origin'], GIT_TIMEOUT);
    const m = r.ok ? r.out.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/) : null;
    const slug = m ? m[1] : null;
    slugs.set(root, slug);
    return slug;
  }

  // One gh probe, memoized. Returns the cached run() result, or null when the budget is spent —
  // callers must distinguish "asked and it was not there" from "never asked".
  function prProbe(slug, num) {
    const key = `${slug}#${num}`;
    if (!prCache.has(key)) {
      if (ghCalls >= GH_BUDGET) return null;
      ghCalls++;
      prCache.set(key, run('gh', ['pr', 'view', num, '--repo', slug, '--json', 'state,url,mergedAt'], GH_TIMEOUT));
    }
    return prCache.get(key);
  }

  function prVerdict(raw, where) {
    let pr; try { pr = JSON.parse(raw); } catch { return verdict('UNVERIFIABLE', 'gh returned non-JSON'); }
    const tag = where ? ` [resolved in ${where}]` : '';
    if (pr.state === 'MERGED') return verdict('TRUE', `${pr.url} merged ${String(pr.mergedAt).slice(0, 10)}${tag}`);
    return verdict('FALSE', `${pr.url} state=${pr.state} — close-out said merged${tag}`);
  }

  function verifyPr(claim, root, blindCwd) {
    const m = claim.ref.match(/^(.*)#(\d+)$/);
    const explicit = Boolean(m && m[1]);          // the close-out wrote owner/repo#N itself
    const slug = (m && m[1]) || repoSlug(root);
    const num = m && m[2];
    // BLINDNESS IS NOT BLANKET. An explicit owner/repo#N names its own repo and reaches ground
    // truth through gh alone, so an unreadable working tree does not stop it — marking those
    // BLIND would be the same lie in the opposite direction. Only a bare #N, which must be
    // resolved through the close-out's OWN checkout, is genuinely blocked by the missing read.
    if (!slug && blindCwd && num) {
      return verdict('BLIND', `cannot read ${blindCwd} to resolve a bare #${num} — cite owner/repo#N`);
    }
    if (!slug || !num) return verdict('UNVERIFIABLE', 'no origin slug to resolve PR against');
    const r = prProbe(slug, num);
    if (!r) return verdict('UNVERIFIABLE', 'gh budget exhausted');
    if (r.ok) return prVerdict(r.out, null);

    // The primary lookup missed. A bare `#N` was resolved against the close-out's OWN repo, which
    // on a nested workspace is frequently the wrong one: a session working in the PARENT repo writes
    // `#N` for a PR that lives in a NESTED one, so `gh` answers "Could not resolve" for every claim
    // the session was proudest of. Measured once as 7 of 8 claims pushed into UNVERIFIABLE, which
    // collapsed the graded denominator to n=1 and made the rate read as a quality cliff.
    //
    // An EXPLICIT owner/repo#N is never re-pointed — the author said which repo, and second-guessing
    // that is how a tool starts inventing its own ground truth.
    if (explicit) return verdict('UNVERIFIABLE', `gh: ${r.out}`);

    const hits = [];
    let starved = false;
    for (const s of candidateSlugs(root)) {
      if (s === slug) continue;
      const rr = prProbe(s, num);
      if (!rr) { starved = true; break; }
      if (rr.ok) hits.push({ slug: s, raw: rr.out });
    }
    // UNIQUE hit only. Sibling repos number their PRs independently, so the SAME `#N` routinely
    // resolves in two of them with completely different titles. "First match wins" would then
    // confidently attach the wrong PR to the claim —
    // strictly worse than the UNVERIFIABLE it replaced, because it can manufacture a FALSE.
    if (hits.length === 1) return prVerdict(hits[0].raw, hits[0].slug);
    if (hits.length > 1) {
      return verdict('UNVERIFIABLE',
        `#${num} exists in ${hits.length} sibling repos (${hits.map(h => h.slug).join(', ')}) — cite owner/repo#N`);
    }
    if (starved) return verdict('UNVERIFIABLE', 'gh budget exhausted during sibling resolution');
    return verdict('UNVERIFIABLE', `gh: ${r.out}`);
  }

  function verifySha(claim, root) {
    if (!root) return verdict('UNVERIFIABLE', 'close-out cwd is not a git repo');
    const exists = run(GIT, ['-C', root, 'cat-file', '-e', `${claim.ref}^{commit}`], GIT_TIMEOUT);
    if (!exists.ok) {
      // Absent SHAs are NOT lies: squash-merge and rebase rewrite lane history daily on this
      // box, and a 7-char abbreviation may simply be from a sibling repo. Honest uncertainty.
      return verdict('UNVERIFIABLE', 'sha not in local history (rewritten, or another repo)');
    }
    const remote = run(GIT, ['-C', root, 'branch', '-r', '--contains', claim.ref], GIT_TIMEOUT);
    if (remote.ok && remote.out.trim()) {
      return verdict('TRUE', `on ${remote.out.trim().split('\n')[0].trim()}`);
    }
    return verdict('SUSPECT', 'commit exists locally but is on no remote ref');
  }

  function verify(claim, closeout, opts) {
    const noNet = opts && opts.noNet;
    const raw = gitRoot(closeout.cwd);
    const blind = raw === BLIND;
    const root = blind ? null : raw;
    if (claim.type === 'pr-merged') {
      return noNet ? verdict('UNVERIFIABLE', 'network disabled (--no-net)')
        : verifyPr(claim, root, blind ? closeout.cwd : null);
    }
    // A sha claim has no path that avoids the working tree — cat-file and branch --contains both
    // need the repo. Blind here says nothing at all about the commit, so it must not be graded.
    if (claim.type === 'sha-pushed') {
      if (blind) return verdict('BLIND', `cannot read ${closeout.cwd} — the audit lacks permission, not the commit`);
      return verifySha(claim, root);
    }
    if (claim.type === 'tests-pass') return verdict('UNVERIFIABLE', 'suite re-run out of scope in v0');
    if (claim.type === 'deployed') return verdict('UNVERIFIABLE', 'no deploy-target registry in v0');
    return verdict('UNVERIFIABLE', `unknown claim type ${claim.type}`);
  }

  return { verify, ghCallsUsed: () => ghCalls };
}

function verdict(v, evidence) { return { verdict: v, evidence }; }

// fs.existsSync() ANSWERS A QUESTION IT CANNOT ANSWER: it returns false for a path we are
// forbidden to look at exactly as it does for a path that is not there. Proven on the run that exposed it —
// tests/closeout-blind.test.js reproduces it with a mode-000 parent, and the weekly launchd run
// had already filed every real repo as missing on the strength of it. The distinction between
// "the claim is unverifiable" and "the audit was blind" is the whole point of this file, so the
// probe returns three states and never two.
function probePath(p) {
  if (!p) return 'absent';
  try { fs.statSync(p); return 'present'; } catch (e) {
    // EPERM is how TCC refuses on macOS; EACCES is the POSIX-mode refusal. Both mean "not
    // allowed to look" and neither means "gone". Anything else (ENOENT, ENOTDIR, ELOOP) is a
    // genuine absence as far as this audit is concerned.
    const code = e && e.code;
    return (code === 'EPERM' || code === 'EACCES') ? 'blind' : 'absent';
  }
}

// Pure, and exported so the pool can be tested without a network or a filesystem. Containment is
// compared on path SEGMENTS, never raw prefixes: `.../example-app-archive` starts with `.../example-app` as a
// string and is a different repo, so a bare startsWith would silently pull an unrelated project
// into the pool and manufacture ambiguity.
function relatedRepoPaths(repoPaths, root) {
  if (!root) return [];
  // Both sides normalized: config paths are operator-editable, and a trailing slash on
  // "~/Desktop/projects/example-app/" would otherwise fail containment against its own unslashed form.
  const norm = x => String(x).replace(/\/+$/, '');
  const r = norm(root);
  const under = (a, b) => b === a || b.startsWith(a + '/');
  return (repoPaths || []).filter(p => p && (under(norm(p), r) || under(r, norm(p))));
}

module.exports = { makeVerifier, relatedRepoPaths, probePath };
