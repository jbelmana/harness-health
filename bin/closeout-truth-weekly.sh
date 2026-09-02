#!/bin/bash
# Weekly rail for tier2/closeout-truth.js. TRIGGERED FROM THE SESSION LEG, not launchd —
# hooks/harness-health-check.js spawns this detached on a 7-day stamp. The launchd job
# (com.example.closeout-truth, Mon 09:15) is retired: it ran as /opt/homebrew/bin/node, which holds
# no Full Disk Access grant, so every ~/Desktop repo read as absent and one such run filed
# every claim blind and exited 0 PASS. A session inherits the operator's own TCC context.
#
# Chassis follows bin/sentinel.sh: pinned PATH, own lock with atomic reclaim, log that survives.
#
# THE WATCHDOG STAYS. It is cheap, and it is the only thing standing between a TCC wedge and a
# zombie that never reports — `git -C` into a denied ~/Desktop does not fail, it BLOCKS FOREVER
# (open(2) hangs while the caller looks alive). See the sentinel README §two legs. If this is ever
# pointed back at launchd, or run from any context without a Desktop grant, exit 124 plus a log
# line naming the fix is what happens instead of silence.
set -u
HH="$(cd "$(dirname "$0")/.." && pwd)" || exit 78
PATH="/opt/homebrew/bin:/usr/bin:/bin"; export PATH
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
mkdir -p "$HH/state" "$HH/logs" || exit 78
LOG="$HH/logs/closeout-truth.log"; : >> "$LOG"
LOCK="$HH/state/.cot-lock"

if ! mkdir "$LOCK" 2>/dev/null; then
  # Held and fresh: a run is live. Stale (>30 min): dead run — reclaim must have ONE winner, so
  # rename-then-remove (mv is atomic; of N racers one wins, the rest get ENOENT). Same rationale
  # as sentinel.sh — concurrent runs mean concurrent appendFileSync on trend.jsonl.
  if [ -z "$(find "$LOCK" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then
    echo "$(date -u +%FT%TZ) SKIP lock held" >> "$LOG"; exit 0
  fi
  REAP="$LOCK.reap.$$"
  if ! mv "$LOCK" "$REAP" 2>/dev/null; then
    echo "$(date -u +%FT%TZ) SKIP reclaim lost" >> "$LOG"; exit 0
  fi
  rmdir "$REAP" 2>/dev/null
  if ! mkdir "$LOCK" 2>/dev/null; then
    echo "$(date -u +%FT%TZ) SKIP relock lost" >> "$LOG"; exit 0
  fi
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

# node pinned absolutely: launchd PATH never sourced .zshrc, and /opt/homebrew/bin/node is the
# hand-linked mise node every hook on this box already depends on.
/opt/homebrew/bin/node "$HH/tier2/closeout-truth.js" >> "$LOG" 2>&1 &
PID=$!
# macOS ships no `timeout`; poll-and-kill is the portable bound. 180s is ~20x the measured 8s run.
WAITED=0
while kill -0 "$PID" 2>/dev/null && [ "$WAITED" -lt 180 ]; do sleep 1; WAITED=$((WAITED + 1)); done
if kill -0 "$PID" 2>/dev/null; then
  kill -9 "$PID" 2>/dev/null
  echo "$(date -u +%FT%TZ) WATCHDOG KILL 180s — likely TCC wedge on a ~/Desktop repo; grant Full Disk Access to /opt/homebrew/bin/node (or run manually from a terminal)" >> "$LOG"
  exit 124
fi
wait "$PID"; RC=$?
echo "$(date -u +%FT%TZ) EXIT $RC" >> "$LOG"
exit "$RC"
