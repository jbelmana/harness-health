#!/bin/bash
# Installs the daily launchd leg. Idempotent: safe to re-run after editing the template.
# The SessionStart leg (T12) is NOT installed here — it edits ~/.claude/settings.json, which is the
# operator's file; this script prints the snippet and stops.
set -eu
LABEL="com.jason.harness-health"
HH="$(cd "$(dirname "$0")" && pwd)"
SRC="$HH/launchd/$LABEL.plist.template"
GEN="$HH/state/$LABEL.plist"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_="$(id -u)"

[ -f "$SRC" ] || { echo "install: missing $SRC" >&2; exit 78; }

# A launchd plist carries absolute paths, so it is GENERATED from the template against this clone's
# own location rather than shipped pre-baked. A pre-baked plist installed from a clone that lives
# somewhere else bootstraps a job pointing at a script that is not this one — and launchd reports it
# healthy right up until 09:03, when it silently execs the wrong file (or nothing).
# `|` and `&` are sed-significant in the replacement; refuse rather than emit a corrupt plist.
case "$HH" in
  *'|'*|*'&'*) echo "install: clone path contains '|' or '&', which the plist substitution cannot express: $HH" >&2; exit 78 ;;
esac

# launchd will not create these; a missing logs/ fails the spawn with an opaque code.
# state/ must exist before the generated plist is written into it.
mkdir -p "$HH/state" "$HH/logs" "$HOME/Library/LaunchAgents"
chmod +x "$HH/bin/sentinel.sh"

sed "s|__HH_DIR__|$HH|g" "$SRC" > "$GEN"
# Fail loudly if any placeholder survived: a literal __HH_DIR__ in ProgramArguments lints clean as
# XML and then execs nothing at 09:03 — the exact silent-green this repo exists to prevent.
if /usr/bin/grep -q '__HH_DIR__' "$GEN"; then
  echo "install: substitution left a __HH_DIR__ placeholder in $GEN" >&2; exit 78
fi

# lint BEFORE bootstrap, and lint the GENERATED file, not the template: `launchctl bootstrap`
# answers a malformed plist with a bare numeric errno.
/usr/bin/plutil -lint "$GEN"

install -m 644 "$GEN" "$DEST"
# bootout first so a re-run replaces the loaded definition instead of erroring 'already bootstrapped'.
launchctl bootout "gui/$UID_/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID_" "$DEST"
# Settle-poll rather than one immediate probe: bootstrap returns before the job is queryable, so a
# single `launchctl print` can report "not found" for a job that loaded perfectly well a moment later
# — an installer that cries failure on a healthy install teaches the operator to ignore it.
loaded=0
for _ in 1 2 3 4 5; do
  if launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1; then loaded=1; break; fi
  sleep 1
done
[ "$loaded" = 1 ] || { echo "install: job did not load — launchctl print gui/$UID_/$LABEL" >&2; exit 1; }

echo "installed: $DEST  (daily 09:03, leg=launchd)"
echo "force a run: launchctl kickstart -k gui/$UID_/$LABEL"

if [ ! -f "$HH/.env" ]; then
  echo
  echo "NOTE: $HH/.env is absent, so notify has no webhook and every run will exit 3 —"
  echo "      by design (a sweep nobody was told about is worse than a known red)."
  echo "      cp .env.example .env && chmod 600 .env, then fill HH_WEBHOOK_URL."
fi

# Absolute, never a bare `node`: a hook runs under a bare PATH where /opt/homebrew/bin is invisible,
# and checks/hooks.js reports a bare interpreter as "interpreter not found". Resolved here, at
# install time, on the machine that will run it.
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="/opt/homebrew/bin/node"
  echo "WARNING: no node on PATH — the snippet below names $NODE_BIN; correct it before pasting." >&2
fi

# The INSTALLED hook lives under ~/.claude/hooks and cannot find this clone from its own path, so the
# snippet carries BOTH roots as environment assignments. HH_MIRROR_ROOT is emitted empty on purpose:
# an empty value keeps the mirror stage off (its correct default — there is no portable guess for a
# repo to commit reports into) while putting the knob in front of the operator instead of in a doc.
cat <<SNIPPET

--- SessionStart leg, NOT applied by this script ---
Add to the SessionStart hooks array in ~/.claude/settings.json, then \`jq empty ~/.claude/settings.json\`:

  {"type": "command", "command": "HH_HOOK_ROOT=$HH HH_MIRROR_ROOT= $NODE_BIN $HOME/.claude/hooks/harness-health-check.js"}

HH_MIRROR_ROOT is empty above, so reports stay in state/pending-mirror and nothing is committed.
Set it to a git repo to have each report copied there and committed on the next session start.
----------------------------------------------------
SNIPPET
