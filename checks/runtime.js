'use strict';
// Runtime rot: the two ways this machine's interpreters and plugin code go stale UNDER a
// harness that still reports green. Both are silent by construction, which is why they get a sentinel.
//
// 1. INTERPRETER CHAIN. /opt/homebrew/bin/{node,npm,npx} are hand-linked to mise installs.
//    A `brew` node upgrade rewrites node and leaves npm/npx pointing into a version dir it
//    just deleted. A dead symlink on PATH is SKIPPED by the shell rather than erroring, so an
//    interactive `npm -v` still works via mise's own shim while every hook and bare cron —
//    which get the plain PATH, not the login one — silently stops running.
// 2. PLUGIN PIN DRIFT. settings.json hook commands hard-code a plugin's version directory
//    (…/cache/<marketplace>/<name>/<version>/hooks/x.mjs). Updating the plugin writes a NEW
//    version dir and does not rewrite settings.json. The old dir often survives, so the file
//    still resolves and T6's hook-integrity check stays green while the harness executes
//    code from a superseded release. Exactly the settings.json:354 context-mode case.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function defaultInterpreters(platform = process.platform, node = process.execPath, search = process.env.PATH || '') {
  if (platform === 'darwin') return ['/opt/homebrew/bin/node', '/opt/homebrew/bin/npm', '/opt/homebrew/bin/npx'];
  const dirs = [path.dirname(node), ...search.split(path.delimiter).filter(p => path.isAbsolute(p))];
  return [node, ...['npm', 'npx'].map(name => {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try { fs.lstatSync(candidate); return candidate; } catch { /* try the next native path */ }
    }
    return path.join(path.dirname(node), name); // missing remains an explicit finding
  })];
}
const CMD_KEY_MAX = 120;                 // mirrors hooks.js so a command keys identically in both

// ANCHORED ON THE PLUGIN CACHE ROOT: `/plugins/cache/<marketplace>/<name>/<semver>/`. A bare
// `/<name>/<semver>/` matches any versioned directory on the machine, and plugin names collide
// hard with brew/npm package names — semgrep, playwright, stripe, discord, sentry and figma are
// all BOTH. Measured: `/opt/homebrew/Cellar/semgrep/1.9.0/bin/semgrep` produced a confident red
// ("pins semgrep 1.9.0 but 2.1.4 is installed") about a brew binary that is not a plugin at all.
// The marketplace segment stays loose ([^/]+) rather than hard-coding the absolute prefix, so a
// relocated CLAUDE_CONFIG_DIR still matches; all 29 registry entries share this cache root today.
//
// Trailing slash is a LOOKAHEAD, not a consumed character: consuming it would let one match eat
// the delimiter the next one needs, hiding a second pin in `…/a/1.0.0/plugins/cache/m/b/2.0.0/`.
// The scan is global because a command may carry the mise realpath
// (`/installs/node/24.19.0/bin/node …`) before the plugin path.
const PIN_RE = '\\/plugins\\/cache\\/([^/]+)\\/([a-z0-9-]+)\\/(\\d+\\.\\d+\\.\\d+)(?=\\/)';

function firstLine(e) { return String((e && e.message) || e).split('\n')[0]; }

// exists + resolves, and nothing more. Deliberately NO executable-bit or binary test:
// /opt/homebrew/bin/npm realpaths to npm-cli.js, a JS file, and a "must be a binary" instinct
// would red a chain that works perfectly.
//
// lstatSync, never existsSync: existsSync FOLLOWS the link, so a dangling symlink reports as
// "missing" and the operator reads the wrong kill class at 3am. lstat separates the two.
function symlinkChain(paths) {
  const list = (paths && paths.length) ? paths : defaultInterpreters();
  const findings = [];
  let inspected = 0;
  for (const p of list) {
    inspected++;
    let st;
    try { st = fs.lstatSync(p); }
    catch {
      findings.push({ severity: 'red', path: p, symptom: 'interpreter missing — hooks and bare crons resolve to nothing' });
      continue;
    }
    if (!st.isSymbolicLink()) continue;   // a real binary sitting there is the healthy end state
    // realpathSync walks the WHOLE chain, so a link-to-link-to-deleted-target is caught at the
    // hop that actually broke — which a single readlink() would report as perfectly fine.
    // ELOOP is a circular chain, not a missing target — same kill class, different repair, so it
    // gets its own word rather than being reported as "dangling" and sending the operator hunting
    // for a file that was never the problem.
    try { fs.realpathSync(p); }
    catch (e) {
      const kind = e && e.code === 'ELOOP' ? 'looping symlink' : 'dangling symlink';
      findings.push({ severity: 'red', path: p, symptom: `${kind} — brew upgrade kill class` });
    }
  }
  return { inspected, findings };
}

// Every cache pin in one command. Shared by pinDrift and check() so the drift comparison and the
// "did anything resolve at all" tally can never disagree about what counts as a pin.
function findPins(command) {
  const pins = [];
  if (typeof command !== 'string' || !command) return pins;
  // Constructed per call. A hoisted /…/g literal carries lastIndex ACROSS calls and would skip
  // matches on alternating commands — invisible to a single-call test, live on a 40-command loop.
  const re = new RegExp(PIN_RE, 'g');
  let m;
  while ((m = re.exec(command))) pins.push({ marketplace: m[1], name: m[2], version: m[3] });
  return pins;
}

// Returns a BARE ARRAY of findings (not {inspected, findings}) — it audits one command and the
// caller owns the count. installedVersions maps bare plugin name -> version string OR an array
// of versions (installed_plugins.json can list the same plugin under several scopes).
//
// Scope, stated as a decision rather than left as a surprise:
//  · Names ABSENT from installedVersions are skipped here, not flagged: a single unknown name is
//    more likely an uninstalled plugin than a broken registry, and T6 already reds a pin whose
//    directory actually vanished. check() escalates only when NOTHING resolves — see below.
//  · Plugins pinned by GIT SHA rather than semver (7 of 28 installed here, e.g. 62a9fd4c2b61)
//    never match the semver regex, so sha-pinned drift is invisible to this check by design.
//    PRERELEASE semvers are invisible for the same reason — `2.0.0-rc.1` (which exists in the
//    cache today, under everything-claude-code) fails the `(?=\/)` lookahead at the `-`.
function pinDrift(command, installedVersions) {
  const findings = [];
  const versions = installedVersions || {};
  const seen = new Set();
  for (const pin of findPins(command)) {
    const want = versions[pin.name];
    if (want === undefined || want === null) continue;
    const installed = (Array.isArray(want) ? want : [want]).filter(Boolean);
    // Match ANY installed version, not the newest: the registry lists a plugin once per scope and
    // those versions can legitimately differ (a local scope deliberately held at an older build
    // than user). Flagging "pinned ≠ max" would false-red a deliberate local pin, so a pin that
    // matches ANY installed scope is clean; only a pin matching NONE of them is drift.
    if (!installed.length || installed.includes(pin.version)) continue;
    const key = pin.name + '@' + pin.version;
    if (seen.has(key)) continue;                     // one pin repeated in a command is one defect
    seen.add(key);
    findings.push({
      severity: 'red',
      path: command.slice(0, CMD_KEY_MAX),
      symptom: `settings.json pins ${pin.name} ${pin.version} but ${installed.join(', ')} is installed — hook runs superseded code`,
    });
  }
  return findings;
}

// installed_plugins.json shape, read off the live file rather than assumed:
//   { version: 2, plugins: { "<name>@<marketplace>": [ { version, installPath, scope, … } ] } }
// The VALUE IS AN ARRAY — the same plugin appears once per scope (sentry is listed twice here,
// local + user). Accessor mirrors context-mode-cache-heal.mjs, which iterates
// Object.entries(ip.plugins || {}) and treats the value as a list of entries.
// Returns NULL when there is no `plugins` key at all. That is a different failure from a registry
// that lists nothing — an upstream schema bump ({version:3, plugin_registry:{…}}) parses fine and
// would otherwise be reported as "lists nothing", sending the operator after a phantom empty
// registry instead of a shape change. Same discipline as lstat-vs-exists above: name the real cause.
function readInstalledVersions(file) {
  return indexPlugins(JSON.parse(fs.readFileSync(file, 'utf8')));
}
function indexPlugins(raw) {
  const plugins = raw && raw.plugins;
  if (!plugins || typeof plugins !== 'object') return null;
  const map = {};
  for (const [key, entries] of Object.entries(plugins)) {
    const at = key.lastIndexOf('@');                  // "<name>@<marketplace>" — split on the LAST @
    const name = at > 0 ? key.slice(0, at) : key;
    for (const e of (Array.isArray(entries) ? entries : [entries])) {
      // installPath's basename is the version dir — the fallback keeps a malformed entry that
      // dropped `version` from silently removing that plugin from drift detection entirely.
      const v = (e && e.version) || (e && e.installPath ? path.basename(e.installPath) : null);
      if (!v) continue;
      if (!map[name]) map[name] = [];
      if (!map[name].includes(v)) map[name].push(v);
    }
  }
  return map;
}

// Synchronous by contract: runCheck() reads out.inspected directly (lib/contract.js).
// Neither unreadable file short-circuits the function — unlike hooks.js, settings.json is only
// HALF this check's world, and an early return would throw away the interpreter-chain findings
// that are the other half.
function check(config) {
  const cfg = config || {};
  const home = os.homedir();
  const chain = symlinkChain(cfg.interpreterPaths);
  const findings = chain.findings.slice();
  let inspected = chain.inspected;

  const pluginsFile = cfg.installedPluginsFile
    || path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  let installed = null;
  try {
    installed = readInstalledVersions(pluginsFile);
    // Three distinct causes, three distinct symptoms — none of them a silent pass, because each
    // leaves every pin in settings.json unverifiable while this check would otherwise report green.
    if (!installed) {
      findings.push({ severity: 'red', path: pluginsFile, symptom: 'installed plugins registry shape unrecognized — no "plugins" key' });
    } else if (Object.keys(installed).length === 0) {
      findings.push({ severity: 'red', path: pluginsFile, symptom: 'installed plugin registry lists nothing — pin drift undetectable' });
    }
  } catch (e) {
    findings.push({ severity: 'red', path: pluginsFile, symptom: `installed plugins unreadable — ${firstLine(e)}` });
  }

  const settingsFile = cfg.settingsFile || path.join(home, '.claude', 'settings.json');
  let settings = null;
  try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); }
  catch (e) {
    findings.push({ severity: 'red', path: settingsFile, symptom: `settings unreadable — ${firstLine(e)}` });
  }

  if (settings && installed) {
    // Counts WIRED ENTRIES, matching hooks.js: a command wired to eleven events is eleven
    // things that can carry a stale pin. Findings memoize per command so one bad pin is one
    // finding no matter how many events fire it.
    const seen = new Set();
    let pinsFound = 0;
    let pinsResolved = 0;
    for (const matchers of Object.values(settings.hooks || {})) {
      for (const m of matchers || []) {
        for (const h of (m && m.hooks) || []) {
          if (!h || typeof h.command !== 'string' || !h.command.trim()) continue;
          inspected++;
          if (seen.has(h.command)) continue;
          seen.add(h.command);
          const pins = findPins(h.command);
          pinsFound += pins.length;
          for (const p of pins) if (installed[p.name] !== undefined) pinsResolved++;
          findings.push(...pinDrift(h.command, installed));
        }
      }
    }
    // The registry can be present, non-empty, and still useless: if its KEY FORMAT changes
    // upstream ("marketplace/name" instead of "name@marketplace"), every name lookup misses, every
    // pin becomes unverifiable, and this check reports a confident PASS — the exact silent-green
    // failure it exists to prevent. Pins are cache-anchored now, so a pin that resolves to nothing
    // is a genuine signal rather than a stray path. Reported once, not once per pin.
    // Gated on the registry actually listing something: an empty registry already reported its own,
    // more specific cause above, and two reds for one root cause is the noise this module avoids
    // everywhere else ("one pin repeated in a command is one defect").
    //
    // The symptom text is FIXED — no pin count in it. lib/registry.js keys finding identity on
    // sha256(`path|symptom`), so a count in the string makes the id move whenever the count moves:
    // measured, the same unfixed drift with 1 pin then 2 pins produced two different ids AND wrote
    // a false `resolved` line for the first, which re-fires the notifier as if it were new. The
    // count rides along as `pinCount`, which the registry never serializes and never hashes.
    if (pinsFound > 0 && pinsResolved === 0 && Object.keys(installed).length > 0) {
      findings.push({
        severity: 'red',
        path: pluginsFile,
        symptom: 'plugin cache pins found in settings.json but none resolved in the registry — key-format drift or registry corruption',
        pinCount: pinsFound,
      });
    }
  }
  return { inspected, findings };
}

module.exports = check;
module.exports.check = check;
module.exports.symlinkChain = symlinkChain;
module.exports.pinDrift = pinDrift;
module.exports.findPins = findPins;
module.exports.readInstalledVersions = readInstalledVersions;

module.exports.defaultInterpreters = defaultInterpreters;
