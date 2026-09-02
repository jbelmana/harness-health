#!/usr/bin/env node
'use strict';
// SessionStart leg: debounced full-scope sentinel run + dead-man + report mirror. Three jobs, in
// this order, because each one exists precisely because a session context can do what launchd
// cannot:
//   · dead-man — the only surface that speaks when the sentinel ITSELF stopped running.
//   · mirror   — ~/Desktop is TCC-denied to launchd (T11, measured: readdir does not fail, it
//                BLOCKS FOREVER), so reports reach the workspace repo from a session or not at all.
//   · spawn    — the session leg's three extra checks (repos, two-homes, skills-lint) read
//                ~/Desktop for the same reason.
// Contract with the harness: never throw, never block, always exit 0, and finish well inside the
// wired 10s timeout — every stage is isolated, every git call is bounded, and the spawn is detached
// with no stdio. Nothing here writes to stdout: SessionStart stdout is injected into the session's
// context, and this hook has nothing to say to the model.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

// SMOKE GUARD — literally the first statement after the requires, before any read, write, git probe
// or spawn. checks/hooks.js EXECUTES this file: config.smokeExec names it, and it is the ONE
// allowlisted entry on the box. Without the guard a sentinel run would smoke-exec the hook, which
// would mirror the in-flight run's half-written reports and SPAWN ANOTHER SENTINEL from inside the
// sentinel — contained only by sentinel.sh's lock and the stamp below. Recursion breaker first,
// fast-check second. stderr, not stdout, for the reason in the header. Top-level `return` in CJS:
// `node --check` accepts it on node 24, the interpreter the wired command pins.
if (process.env.HARNESS_HEALTH_SMOKE === '1') { process.stderr.write('smoke ok\n'); return; }

// TEST SEAMS — four env overrides, each defaulting to the production path, each read exactly once.
// They exist because the branches that matter most here are the ones a healthy box never takes: an
// unparseable heartbeat, a corrupt stamp, a git that fails mid-mirror, a child that cannot be
// spawned at all. tests/harness-health-hook.test.js drives this file as a child process against a
// throwaway root so those branches are exercised for real rather than reasoned about.
//
// HH_HOOK_ROOT and HH_MIRROR_ROOT are NOT just seams — they are how an operator points the INSTALLED
// copy of this file (which lives under ~/.claude/hooks and cannot find the clone from __dirname) at
// their own layout. install.sh emits the settings.json snippet carrying both, HH_MIRROR_ROOT empty
// so the mirror stage stays off until it is deliberately pointed somewhere. The default below is a
// convention, not a guess about your disk: the spawn stage refuses to fork out of a directory that
// holds no sentinel rather than launching a shell at a path that is not there.
const HH = process.env.HH_HOOK_ROOT || path.join(os.homedir(), 'src', 'harness-health');
// Where reports are mirrored to. Empty = the mirror stage is off, which is the correct default for
// anyone who has no such repo; an invented path would create directories in someone's home.
const WORKSPACE = process.env.HH_MIRROR_ROOT || '';
const SHELL = process.env.HH_HOOK_SHELL || '/bin/bash';
const STAMP = path.join(HH, 'state', 'last-session-run');
const HB = path.join(HH, 'state', 'heartbeat.json');
const MIRROR_SRC = path.join(HH, 'state', 'pending-mirror');
// Repo-relative, and it is ALSO the git pathspec — which is why it is lowercase while the design
// spec and the Finder both say `Docs`. MEASURED: the on-disk directory really is `Docs`,
// but every tracked entry under it is indexed as `docs/`, and `git add -- Docs/harness-health`
// silently ADJUSTS to the index's case (core.ignorecase). A follow-up `git diff --cached --
// Docs/harness-health` then matches NOTHING — pathspecs are case-sensitive even when the filesystem
// is not — so the first run staged the report and committed nothing. APFS is case-insensitive, so
// the mkdir/copy below land in the same directory either way; git is the party with an opinion.
const MIRROR_REL = path.join('docs', 'harness-health');
const MIRROR_DST = WORKSPACE ? path.join(WORKSPACE, MIRROR_REL) : '';
const DEBOUNCE_MS = 24 * 3.6e6;
// closeout-truth rides the SESSION leg, not launchd, for the same TCC reason the other three
// session-only checks do -- and it learned it the expensive way. Its weekly launchd run filed its
// whole batch of claims as "not a git repo" and exited 0 PASS, because the job's node holds no Full
// Disk Access grant and every repo under a protected root probed as unreadable. The alternative fix
// was to grant FDA to that node binary, but it is a hand-linked version-manager symlink -- an
// upgrade moves the target and silently voids the grant, and the grant would cover every hook on
// the box. A session inherits the operator's own TCC context and needs no grant at all.
const CLOSEOUT_STAMP = path.join(HH, 'state', 'last-closeout-run');
// WEEKLY, matching the cadence the retired launchd job held (Mon 09:15). It is the expensive leg:
// a full transcript sweep and up to 100 gh calls, so it does not belong on the 24h stamp.
const CLOSEOUT_DEBOUNCE_MS = 7 * 24 * 3.6e6;
const DEAD_MAN_H = 48;
// 3s × at most 3 calls = 9s, which fits inside the entry's wired 10s timeout with the node start-up
// to spare. A mirror that cannot finish in 3s per git call is a repo in trouble (index.lock, a
// rebase in progress), and the right answer there is to retry next session, not to hold up the operator's
// session start while git waits on a lock nobody is going to release.
const GIT_TIMEOUT_MS = 3000;
// ABSOLUTE git, never a bare `git`. MEASURED: the first entry on the PATH was a bash SHIM named
// `git`, installed by a terminal orchestrator to attribute commits. Enabled by an env var the
// orchestrator exports into every terminal it launches, it APPENDS `-m "Co-authored-by: …"` to any
// `git commit`. Appended, so it lands after this hook's `--` and git reads the trailer as two
// pathspecs: `error: pathspec '-m' did not match any file(s)`, and the mirror never commits. A hook
// inherits the session's environment, so which git it gets would otherwise depend on which terminal
// the operator opened. Same discipline as bin/sentinel.sh's PATH pin, same order.
const GIT = process.env.HH_GIT || ['/opt/homebrew/bin/git', '/usr/bin/git'].find(p => fs.existsSync(p)) || 'git';

function firstLine(e) { return String((e && e.message) || e).split('\n')[0]; }

// Stage isolation. A single outer try/catch would COUPLE the three: one malformed heartbeat.json
// and the mirror and the spawn both stop happening — the sentinel goes quiet, and the alarm that
// exists to notice that is the very thing that broke. Each stage now fails alone, and out loud.
function stage(name, fn) {
  try { fn(); } catch (e) { process.stderr.write(`harness-health ${name} skipped: ${firstLine(e)}\n`); }
}

// Dead-man FIRST — it must fire even when the run itself is debounced, which is nearly every session
// start, since the run itself is once a day.
//
// heartbeat.json is SHARED BY BOTH LEGS (T10 OBS-6): bin/run-checks.js writes one file per run,
// whichever leg ran last. v1 semantics are therefore "either leg's run proves the sentinel lives" —
// age alone, leg ignored. Deliberately weaker than per-leg freshness: a launchd leg firing daily
// while the session leg is dead keeps this quiet, and the session-only checks (repos, two-homes,
// skills-lint) would go unrun without a word. Per-leg freshness is Tier-1.1.
//
// KNOWN GAP (Tier-1.1, reported in the T12 report): a SessionStart hook that exits 0 surfaces
// stdout to the session and stderr only to transcript mode, so this line may reach no human. The
// design spec §Dead-man puts the loop-closing alarm in morning-brief, which prints into the
// session — that check, not a channel change here, is the real fix. This stays as the cheap
// belt-and-braces the brief specifies.
stage('dead-man', () => {
  if (!fs.existsSync(HB)) {
    process.stderr.write('HARNESS-HEALTH DEAD-MAN: no heartbeat file — sentinel has never run\n');
    return;
  }
  const ageH = (Date.now() - Date.parse(JSON.parse(fs.readFileSync(HB, 'utf8')).ts)) / 3.6e6;
  // Date.parse of a missing or malformed ts is NaN, and `NaN > 48` is FALSE — a truncated heartbeat
  // would read as a healthy one, forever. Unreadable liveness is not liveness.
  if (!Number.isFinite(ageH)) {
    process.stderr.write('HARNESS-HEALTH DEAD-MAN: heartbeat has no readable ts — treating as dead\n');
    return;
  }
  if (ageH > DEAD_MAN_H) {
    process.stderr.write(`HARNESS-HEALTH DEAD-MAN: last heartbeat ${ageH.toFixed(0)}h ago — sentinel may be dead\n`);
  }
});

// Mirror pending reports into the workspace repo (TCC-safe here: a session can read ~/Desktop).
//
// COPY → COMMIT → UNLINK, and the order is the entire point. Renaming first moves the report out of
// pending-mirror BEFORE git is known good: one index.lock, one rebase in progress, one anything,
// and the report sits at the destination uncommitted while the NEXT run's "nothing pending"
// early-out steps straight over it — orphaned forever, with only a stderr line nobody reads to say
// so. Copying leaves the original in place until the commit has actually landed, so a failed run
// simply retries next session. It also sidesteps EXDEV: ~/src and ~/Desktop can sit on
// different volumes, and renameSync cannot cross one.
//
// execFileSync with an argv ARRAY, never a shell string: checks/hooks.js holds every subprocess in
// this repo to that bar, and a report filename is data, not something a shell should get to parse.
stage('mirror', () => {
  const pending = fs.existsSync(MIRROR_SRC)
    ? fs.readdirSync(MIRROR_SRC).filter(f => !f.startsWith('.')) : [];
  // No mirror root configured. Silent while there is nothing to mirror — that is simply a box that
  // does not use this stage — but LOUD the moment reports are piling up with nowhere to go, because
  // a report written and never delivered is the same failure as a notifier that never fired.
  if (!MIRROR_DST) {
    if (pending.length) {
      process.stderr.write(`harness-health: ${pending.length} report(s) pending and HH_MIRROR_ROOT is unset — nothing is being mirrored\n`);
    }
    return;
  }
  const atDst = fs.existsSync(MIRROR_DST) ? fs.readdirSync(MIRROR_DST).length : 0;
  // Nothing pending AND nothing at the destination: `git add` over a pathspec that matches nothing
  // is a fatal, so there is nothing to do and no reason to make git say so on a fresh clone.
  if (!pending.length && !atDst) return;
  fs.mkdirSync(MIRROR_DST, { recursive: true });
  // COPY, THEN PIN THE IDENTITY OF WHAT WAS COPIED — the unlink at the end of this stage is only
  // allowed to delete the exact bytes this run mirrored.
  //
  // THE RACE: bin/run-checks.js publishes its report with `renameSync` INTO this directory, and the
  // report name is `<local-date>-<leg>.md` — so a launchd leg finishing while a session start is
  // mirroring lands a NEW file over the SAME name. Sequence, all of it real: this stage lists the
  // name, copies the old bytes, spends up to 9s in three bounded git calls, and then unlinks the
  // name — which by then refers to a report that was never copied and never committed. It is gone,
  // silently, and the next run's "nothing pending" early-out steps straight over the gap. The one
  // report guaranteed to be lost this way is the one written while the operator was starting a
  // session, i.e. exactly when the box is being used.
  //
  // `ino` is the discriminator, because the writer uses rename: the replacement is a DIFFERENT
  // inode, even at the same path with the same size. size and mtimeMs ride along as belt-and-braces
  // for a hypothetical in-place rewrite that reuses the inode. Statted on BOTH sides of the copy so
  // a rename landing mid-copy is caught too, and every failure direction is the safe one — an
  // unrecognised file stays PENDING, and a pending file is re-copied and re-committed next session
  // (the stage is already idempotent: `git add` is unconditional and a byte-identical re-mirror
  // commits nothing).
  const idOf = (f) => { try { const s = fs.statSync(path.join(MIRROR_SRC, f)); return `${s.ino}|${s.size}|${s.mtimeMs}`; } catch { return null; } };
  const same = (a, b) => a !== null && a === b;
  const copied = [];
  for (const f of pending) {
    const before = idOf(f);
    fs.copyFileSync(path.join(MIRROR_SRC, f), path.join(MIRROR_DST, f));
    if (same(before, idOf(f))) copied.push({ f, id: before });
  }
  const git = (...args) => execFileSync(GIT, ['-C', WORKSPACE, ...args],
    { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  // UNCONDITIONAL, not gated on pending.length — this is what makes the stage self-healing.
  // Whatever a previously failed run left uncommitted at the destination is swept into this commit.
  git('add', '--', MIRROR_REL);
  // Two deliberate narrowings of the brief's `add && commit`:
  //  · ASK FIRST. A same-named report re-mirrored byte-identically stages nothing, git exits 1 on
  //    "nothing to commit", and the operator gets an alarming line about a hook that did exactly
  //    the right thing. Noise from the watchman is how a watchman gets ignored.
  //  · PATHSPEC on the commit. The mirror destination is a repo the operator works in, and it is
  //    routinely mid-edit; a bare `git commit` would sweep whatever they had staged into a commit
  //    titled "harness-health report mirror". With a pathspec, git commits those paths and
  //    nothing else.
  if (git('diff', '--cached', '--name-only', '--', MIRROR_REL).trim()) {
    git('commit', '--quiet', '-m', 'Improvement: harness-health report mirror', '--', MIRROR_REL);
  }
  // Reached only when no git call threw: either the commit landed, or the index was already clean
  // because the destination copy is byte-identical to what is committed. Both mean durable, and
  // only then does the pending original go — and only if it is still the SAME original, re-checked
  // here because the git calls above are the long part of this stage and the whole window for a
  // sentinel run to publish a replacement over the same name.
  for (const c of copied) if (same(c.id, idOf(c.f))) fs.unlinkSync(path.join(MIRROR_SRC, c.f));
});

// Debounce the real run to once per 24h, then spawn the SESSION leg — the full roster.
// bin/sentinel.sh is invoked by absolute path but derives its own HH from its location (T11), so a
// second clone runs against itself; this path decides WHICH sentinel runs, not where it looks.
stage('spawn', () => {
  // `Number(...) || 0` and a swallowed read: a missing stamp is the first run ever, and a CORRUPT
  // stamp yields NaN — `Date.now() - NaN > DEBOUNCE_MS` is false forever, which would silently
  // retire the session leg with no error anywhere. Both degrade to "run now".
  let last = 0;
  try { last = Number(fs.readFileSync(STAMP, 'utf8')) || 0; } catch { last = 0; }
  if (Date.now() - last < DEBOUNCE_MS) return;
  fs.mkdirSync(path.dirname(STAMP), { recursive: true });
  // Stamped BEFORE the spawn: a sentinel that fails to start must not be re-attempted at every
  // session start for the rest of the day. The dead-man above is what notices that it never ran.
  fs.writeFileSync(STAMP, String(Date.now()));
  // A detached spawn with stdio:'ignore' of a script that is not there fails INSIDE the child: bash
  // exits 127 into a void, nothing is written, and the session leg retires itself in total silence
  // until the dead-man notices days later. The installed copy of this hook cannot find the clone
  // from __dirname, so a wrong HH_HOOK_ROOT is the likeliest misconfiguration there is — checked
  // here, where the fix (one env var in the settings.json hook command) can actually be named.
  const sentinel = path.join(HH, 'bin', 'sentinel.sh');
  if (!fs.existsSync(sentinel)) {
    process.stderr.write(`harness-health: no sentinel at ${sentinel} — set HH_HOOK_ROOT on this hook's command to your clone\n`);
    return;
  }
  const child = spawn(SHELL, [sentinel, '--leg=session'],
    { detached: true, stdio: 'ignore' });
  // An unlistened 'error' (the interpreter itself missing or not executable) is an UNCAUGHT
  // exception — a stack trace on every session start, from the hook whose contract is never to throw.
  child.on('error', e => process.stderr.write(`harness-health spawn failed: ${firstLine(e)}\n`));
  child.unref();
});

// Its own stamp, never the sentinel's: the two cadences are 24h and 7d, and sharing one stamp
// would either run closeout-truth daily or hold the sentinel back for a week. Same corrupt-stamp
// degradation as above -- unreadable or NaN means "run now", because the failure that must never
// happen silently is the leg quietly retiring itself.
stage('closeout', () => {
  let last = 0;
  try { last = Number(fs.readFileSync(CLOSEOUT_STAMP, 'utf8')) || 0; } catch { last = 0; }
  if (Date.now() - last < CLOSEOUT_DEBOUNCE_MS) return;
  fs.mkdirSync(path.dirname(CLOSEOUT_STAMP), { recursive: true });
  fs.writeFileSync(CLOSEOUT_STAMP, String(Date.now()));
  // The SAME weekly script the launchd job ran, not a bare node call: it owns the lock with atomic
  // reclaim, the 180s watchdog and the log that survives. Only the trigger moved.
  const child = spawn(SHELL, [path.join(HH, 'bin', 'closeout-truth-weekly.sh')],
    { detached: true, stdio: 'ignore' });
  child.on('error', e => process.stderr.write(`harness-health closeout spawn failed: ${firstLine(e)}\n`));
  child.unref();
});
