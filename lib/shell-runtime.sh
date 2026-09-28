# Sourced by the existing shell rails before their restricted PATH is applied.
# HH_NODE_BIN is an explicit absolute executable, never a shell command string.
if [ -n "${HH_NODE_BIN:-}" ]; then
  NODE_BIN="$HH_NODE_BIN"
elif [ "$(uname -s)" = Darwin ]; then
  NODE_BIN=/opt/homebrew/bin/node
else
  NODE_BIN="$(command -v node || true)"
fi
case "$NODE_BIN" in
  /*) [ -x "$NODE_BIN" ] || { echo 'harness-health: node interpreter unavailable; set HH_NODE_BIN' >&2; exit 78; } ;;
  *) echo 'harness-health: HH_NODE_BIN must resolve to an absolute executable' >&2; exit 78 ;;
esac
# Retain the historical Mac tool path; add the selected interpreter directory on
# other hosts so bundled npm/npx and node subprocesses resolve consistently.
if [ "$(uname -s)" = Darwin ]; then
  PATH="/opt/homebrew/bin:/usr/bin:/bin"
else
  PATH="$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin"
fi
export PATH
