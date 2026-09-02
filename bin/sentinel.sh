#!/bin/bash
# The rails around bin/run-checks.js: one run at a time, one pinned environment, one log line that
# survives the run. Chassis pattern: bash rails around a node runner — lock, rotation,
# env pin, exit passthrough — the shape that survives launchd unattended for months.
set -u
# Derived from the script's own location, not from a hardcoded path: install.sh already refuses to
# bootstrap a plist whose absolute paths do not match the clone it ran from, and this is the other
# half of that coherence — a copy of this repo runs against ITSELF or not at all.
HH="$(cd "$(dirname "$0")/.." && pwd)" || exit 78
LOCK="$HH/state/.lock"; LOG="$HH/logs/sentinel.log"
# Pinned, not inherited. launchd hands a job a three-entry PATH that has never sourced .zshrc, and
# mise's node lives nowhere on it (reference_mise_node_not_on_hook_path). node is invoked absolutely
# below regardless; this pin is for the git/launchctl/rg the checks shell out to.
PATH="/opt/homebrew/bin:/usr/bin:/bin"; export PATH
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN   # precedence trap — spec decision 8
# state/ and logs/ are gitignored, so a fresh clone has neither, and launchd does NOT create the
# directory behind StandardOutPath — it fails the spawn instead. Made before anything writes.
mkdir -p "$HH/state" "$HH/logs" || exit 78
# Created empty so the size probe below never redirects from a missing file: `wc -c < missing`
# reports through the SHELL's stderr, which under launchd is logs/launchd.err — a spurious error
# line in the file an operator reads to decide whether the job is healthy.
: >> "$LOG"
# allexport ON while sourcing: a plain `.` leaves the assignments as shell variables, and
# run-checks.js reads process.env.HH_WEBHOOK_URL — the webhook would be invisible to node and every
# run would exit 3 with a 0600 .env sitting right there. (Deviation from the T11 brief, deliberate.)
if [ -f "$HH/.env" ]; then set -a; . "$HH/.env"; set +a; fi
if ! mkdir "$LOCK" 2>/dev/null; then
  # Held and FRESH: someone is sweeping right now. Not an error — say so and leave.
  if [ -z "$(find "$LOCK" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then
    echo "$(date -u +%FT%TZ) SKIP lock held" >> "$LOG"; exit 0
  fi
  # STALE (>30 min) means a dead run, and reclaim must have exactly ONE winner. The obvious
  # rmdir-then-mkdir lets EVERY racer win: measured with 3 concurrent runs, all three reclaimed the
  # same dead lock and swept together. Concurrent appendFileSync on state/registry.jsonl is how a
  # MID-FILE torn line gets written, and lib/registry.js tolerates a torn TRAILING line but throws on
  # a middle one — an unreadable registry re-announces every open finding forever.
  #
  # mv is an atomic rename: of N racers, one succeeds and the rest get ENOENT.
  REAP="$LOCK.reap.$$"
  mv "$LOCK" "$REAP" 2>/dev/null
  if [ -d "$REAP" ]; then
    # We may have renamed a lock that a FASTER racer had just created fresh — the one window the
    # rename alone does not close. Re-checking the age of what we actually took, and putting it back
    # if it is young, is what keeps two sweeps from running at once.
    if [ -z "$(find "$REAP" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then
      mv "$REAP" "$LOCK" 2>/dev/null
      echo "$(date -u +%FT%TZ) SKIP lock held (reclaim aborted — lock was refreshed)" >> "$LOG"; exit 0
    fi
    rmdir "$REAP" 2>/dev/null
  fi
  # Losing here is normal, not EX_CONFIG. 78 would be a lie the operator has to chase, and under
  # launchd every non-zero exit becomes a checks/fleet.js red against this very job.
  # 2>/dev/null or the loser's `mkdir: File exists` lands in logs/launchd.err — the file an operator
  # reads to decide whether the job is healthy. Losing a race is a log line, not an error stream.
  mkdir "$LOCK" 2>/dev/null || { echo "$(date -u +%FT%TZ) SKIP lost reclaim race" >> "$LOG"; exit 0; }
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT
# The signal traps must KILL THE CHILD, not just exit. Measured: a bare `exit 143` left
# node reparented to PID 1, still sweeping, with the lock already released — so the next invocation
# acquires a free lock mid-sweep and two runs append to one registry. This is routine, not exotic:
# install.sh's bootout, logout and shutdown all TERM every agent.
# `${node_pid:-}` with an -n test, never `${node_pid:-0}` — `kill -9 0` signals the whole PROCESS
# GROUP, so a signal arriving before node starts would SIGKILL this shell, skip the EXIT trap and
# orphan the lock: the exact failure this trap exists to prevent.
trap 'if [ -n "${node_pid:-}" ]; then kill -9 "$node_pid" 2>/dev/null; fi; rmdir "$LOCK" 2>/dev/null; exit 143' INT TERM HUP
[ "$(wc -c < "$LOG")" -gt 512000 ] && mv "$LOG" "$LOG.1"
# WATCHDOG. Measured: under launchd, readdir() on a TCC-protected directory (~/Desktop,
# ~/Documents) does not fail — it BLOCKS FOREVER in open(2), with no denial and no prompt the job can
# answer. An unbounded run wedges, holds the lock, writes no heartbeat and no report, and looks
# `state = running` forever. macOS ships no timeout(1), so: background, poll, kill.
# 124 is timeout(1)'s convention, and it is the ONLY code this system uses for "did not finish".
TIMEOUT="${HH_TIMEOUT_SEC:-300}"   # a full session-leg sweep measures ~1.4s; 300 is not a budget
/opt/homebrew/bin/node "$HH/bin/run-checks.js" "$@" >> "$LOG" 2>&1 &
node_pid=$!
waited=0
while kill -0 "$node_pid" 2>/dev/null && [ "$waited" -lt "$TIMEOUT" ]; do sleep 1; waited=$((waited + 1)); done
if kill -0 "$node_pid" 2>/dev/null; then
  kill -9 "$node_pid" 2>/dev/null; wait "$node_pid" 2>/dev/null
  rc=124
  echo "$(date -u +%FT%TZ) WATCHDOG killed run-checks after ${TIMEOUT}s — a check is blocked (TCC?)" >> "$LOG"
else
  wait "$node_pid"; rc=$?
fi
# The one line a human greps. Written even when node dies, which is the whole point of not using -e.
echo "$(date -u +%FT%TZ) EXIT $rc leg=${1:---leg=launchd}" >> "$LOG"
exit $rc
