'use strict';
// Config loading, extracted from bin/run-checks.js when a second consumer appeared
// (tests/mirror-coverage.test.js reads the SHIPPED config to enforce twin coverage). A test that
// re-implemented tilde expansion would be testing its own copy of the rule, not the one that runs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The operator's own roster is machine-specific and stays OUT of git (see .gitignore): `config.json`
// is the live file, `config.example.json` is the committed neutral shape a fresh clone runs against.
const LOCAL_CONFIG = 'config.json';
const EXAMPLE_CONFIG = 'config.example.json';

// Which file a run should read. An explicit override (HH_CONFIG) always wins — including when it
// names a file that does not exist, because a caller that asked for a specific config and got a
// SILENT fallback to the example would sweep a fictional roster and report it as this box's health.
// That is the exact silent-green failure this repo exists to catch, aimed at its own loader.
function resolveConfigFile(root, override) {
  if (override) return override;
  const local = path.join(root, LOCAL_CONFIG);
  return fs.existsSync(local) ? local : path.join(root, EXAMPLE_CONFIG);
}

// True when a run is grading the SHIPPED example rather than a real roster. Callers use it to say so
// out loud: an unnoticed example run looks exactly like a healthy box.
function isExampleConfig(file) { return path.basename(String(file || '')) === EXAMPLE_CONFIG; }

// NOTHING downstream expands `~`: fs.existsSync('~/src/example-app') is false. A config
// shipping literal tildes would red every repo as missing, every heartbeat log as never written and
// every mirror pair as "source of truth missing" — and the run would still exit 2, which LOOKS
// exactly like the failure it was supposed to find. Expanded once, here, at the boundary.
function expandTilde(value) {
  if (typeof value === 'string') {
    return value === '~' ? os.homedir()
      : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  }
  if (Array.isArray(value)) return value.map(expandTilde);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandTilde(v)]));
  }
  return value;
}

function loadConfig(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('config must be a JSON object');
  }
  return expandTilde(parsed);
}

module.exports = { loadConfig, expandTilde, resolveConfigFile, isExampleConfig, LOCAL_CONFIG, EXAMPLE_CONFIG };
