const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { symlinkChain, pinDrift } = require('../checks/runtime.js');

test('dangling symlink is red', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-s-'));
  const link = path.join(dir, 'node');
  fs.symlinkSync(path.join(dir, 'gone'), link);
  const r = symlinkChain([link]);
  assert.equal(r.findings[0].severity, 'red');
});
test('settings pin not matching installed version is red', () => {
  const r = pinDrift('cmd /x/plugins/cache/m/context-mode/0.9.17/h.mjs', { 'context-mode': '1.0.169' });
  assert.equal(r.length, 1);
});

// --- regression guards: each covers a defect the two tests above pass straight through ---

const runtime = require('../checks/runtime.js');
const { fid } = require('../lib/registry.js');
const PIN = 'cmd /x/plugins/cache/m/context-mode/0.9.17/h.mjs';

// A SYNTHETIC healthy interpreter, for every test below whose subject is the PLUGIN-PIN half and
// which needs the interpreter half to contribute nothing.
//
// These calls used to pass the REAL `/opt/homebrew/bin/node`, and that made the suite's own gate
// depend on the exact machine state this module exists to catch: brew node is hand-linked to mise
// here, a `brew upgrade node` leaves it dangling, and the very next run of `assert.deepEqual(…, [])`
// turned a TRUE POSITIVE from checks/runtime.js into a red test suite. Bootstrapping a detector's
// tests on the presence of the defect it detects is backwards — the live check still walks the real
// chain on every sentinel run, which is where that finding belongs.
//
// A link-to-real-file, because `symlinkChain` short-circuits on a non-symlink and would then never
// exercise the realpath walk at all: this fixture is the healthy END of that walk, not a bypass of it.
// `interpreterPaths: []` is NOT the substitute — an empty list falls back to DEFAULT_INTERPRETERS,
// i.e. all three real paths (checks/runtime.js:45).
const healthyNode = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-interp-'));
  const real = path.join(dir, 'node-24.0.0'); fs.writeFileSync(real, '#!/bin/sh\n');
  const link = path.join(dir, 'node'); fs.symlinkSync(real, link);
  return link;
})();

// existsSync FOLLOWS a link, so a dangling symlink would report the "missing" symptom and the
// operator would chase the wrong kill class. Both branches are red — only the wording separates them.
test('dangling and missing are red under DIFFERENT symptoms', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-sym-'));
  const dangling = path.join(dir, 'npm');
  fs.symlinkSync(path.join(dir, 'gone'), dangling);
  const r = symlinkChain([dangling, path.join(dir, 'absent')]);
  assert.equal(r.inspected, 2);
  assert.match(r.findings[0].symptom, /dangling symlink/);
  assert.match(r.findings[1].symptom, /interpreter missing/);
});

// A circular chain is the same kill class but a different repair, so it gets its own word rather
// than sending the operator hunting for a missing target that was never the problem.
test('a symlink loop is red and says so', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-loop-'));
  const a = path.join(dir, 'a'); const b = path.join(dir, 'b');
  fs.symlinkSync(b, a); fs.symlinkSync(a, b);          // a -> b -> a
  const r = symlinkChain([a]);
  assert.equal(r.findings[0].severity, 'red');
  assert.match(r.findings[0].symptom, /looping symlink/);
});

test('a symlink that resolves, and a real file, are both clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-ok-'));
  const real = path.join(dir, 'node'); fs.writeFileSync(real, '#!/bin/sh\n');
  const hop1 = path.join(dir, 'hop1'); fs.symlinkSync(real, hop1);
  const hop2 = path.join(dir, 'hop2'); fs.symlinkSync(hop1, hop2);   // link -> link -> file
  const r = symlinkChain([real, hop2]);
  assert.deepEqual(r.findings, []);
  assert.equal(r.inspected, 2);
});

// A hoisted /…/g literal keeps lastIndex between calls and silently skips every other command.
test('repeated calls are independent (no regex state leak)', () => {
  const installed = { 'context-mode': '1.0.169' };
  assert.equal(pinDrift(PIN, installed).length, 1);
  assert.equal(pinDrift(PIN, installed).length, 1);
});

// Adjacent pins share the delimiter slash; consuming it would hide the second one.
test('two pins in one command are both reported', () => {
  const r = pinDrift('/c/plugins/cache/m/plug-one/1.0.0/plugins/cache/m/plug-two/2.0.0/x',
    { 'plug-one': '9.9.9', 'plug-two': '8.8.8' });
  assert.equal(r.length, 2);
});

// Plugin names collide with brew/npm package names — semgrep, playwright, stripe, discord, sentry
// and figma are all BOTH. Without the cache anchor, a brew binary reds as a stale plugin pin.
test('a versioned path outside the plugin cache is never a pin', () => {
  const installed = { semgrep: '2.1.4', node: '99.0.0', 'context-mode': '1.0.169' };
  assert.deepEqual(pinDrift('/opt/homebrew/Cellar/semgrep/1.9.0/bin/semgrep --config x', installed), []);
  assert.deepEqual(pinDrift('/usr/local/lib/node_modules/stripe/8.0.0/cli.js', { stripe: '0.5.1' }), []);
  // A real pin alongside a decoy interpreter path: only the cache-anchored one is considered.
  assert.deepEqual(runtime.findPins('/installs/node/24.19.0/bin/node /c/plugins/cache/m/context-mode/1.0.169/h.mjs')
    .map(p => p.name), ['context-mode']);
  assert.deepEqual(pinDrift('/installs/node/24.19.0/bin/node /c/plugins/cache/m/context-mode/1.0.169/h.mjs',
    installed), []);
});

test('matching pin is clean, including a multi-scope version array', () => {
  assert.deepEqual(pinDrift(PIN.replace('0.9.17', '1.0.169'), { 'context-mode': '1.0.169' }), []);
  assert.deepEqual(pinDrift(PIN, { 'context-mode': ['1.0.169', '0.9.17'] }), []);
});

// A cache pin whose name is absent from the registry is skipped by pinDrift itself — check()
// escalates only when NOTHING resolves (see the key-format-drift test below).
test('an unknown plugin name is not flagged by pinDrift', () => {
  assert.deepEqual(pinDrift('/c/plugins/cache/m/never-installed/1.0.0/h.mjs',
    { 'context-mode': '1.0.169' }), []);
});

// installed_plugins.json values are ARRAYS keyed "<name>@<marketplace>" — the shape the sketch missed.
test('accessor reads the real installed_plugins.json shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-ip-'));
  const f = path.join(dir, 'installed_plugins.json');
  fs.writeFileSync(f, JSON.stringify({ version: 2, plugins: {
    'context-mode@claude-context-mode': [{ version: '1.0.169', installPath: '/c/claude-context-mode/context-mode/1.0.169' }],
    'sentry@claude-plugins-official': [{ version: '1.3.2', scope: 'local' }, { version: '1.3.2', scope: 'user' }],
    'hookify@claude-plugins-official': [{ installPath: '/c/o/hookify/62a9fd4c2b61' }],
  } }));
  const map = runtime.readInstalledVersions(f);
  assert.deepEqual(map['context-mode'], ['1.0.169']);
  assert.deepEqual(map.sentry, ['1.3.2']);                 // duplicate scopes collapse to one
  assert.deepEqual(map.hookify, ['62a9fd4c2b61']);         // version falls back to the installPath dir
});

// A schema bump parses fine and yields no versions — reporting that as "lists nothing" would send
// the operator after a phantom empty registry instead of the shape change that actually happened.
test('missing plugins key is a shape error, empty plugins map is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-shape-'));
  const bumped = path.join(dir, 'bumped.json');
  fs.writeFileSync(bumped, JSON.stringify({ version: 3, plugin_registry: { 'a@b': [] } }));
  assert.equal(runtime.readInstalledVersions(bumped), null);
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, JSON.stringify({ version: 2, plugins: {} }));
  assert.deepEqual(runtime.readInstalledVersions(empty), {});

  const shape = runtime({ interpreterPaths: [healthyNode], installedPluginsFile: bumped });
  assert.match(shape.findings[0].symptom, /shape unrecognized/);
  const none = runtime({ interpreterPaths: [healthyNode], installedPluginsFile: empty });
  assert.match(none.findings[0].symptom, /lists nothing/);
  // One root cause, one finding: the empty registry must not ALSO trip the pins-unresolvable red.
  assert.equal(none.findings.length, 1);
});

// A registry that parses, is non-empty, and still resolves NOTHING: an upstream key-format change
// ("marketplace/name" instead of "name@marketplace") makes every pin unverifiable while the
// per-pin comparison stays silent and the check reports a confident PASS.
test('pins found but none resolvable in the registry is red', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-keys-'));
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { command: '/c/plugins/cache/claude-context-mode/context-mode/1.0.169/hooks/pretooluse.mjs' },
  ] }] } }));
  const drifted = path.join(dir, 'drifted.json');
  fs.writeFileSync(drifted, JSON.stringify({ version: 2, plugins: {
    'claude-context-mode/context-mode': [{ version: '1.0.169' }],   // key format changed upstream
  } }));
  const r = runtime({ interpreterPaths: [healthyNode], settingsFile: settings, installedPluginsFile: drifted });
  assert.ok(r.findings.some(f => f.severity === 'red' && /none resolved in the registry/.test(f.symptom)),
    `expected key-format-drift red, got ${JSON.stringify(r.findings)}`);

  // Control: the SAME settings against a correctly-keyed registry is clean.
  const ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, JSON.stringify({ version: 2, plugins: {
    'context-mode@claude-context-mode': [{ version: '1.0.169' }],
  } }));
  assert.deepEqual(runtime({ interpreterPaths: [healthyNode], settingsFile: settings, installedPluginsFile: ok }).findings, []);

  // IDENTITY STABILITY. lib/registry.js keys findings on sha256(`path|symptom`). A pin count in
  // the symptom would move the id as the count moves, so the SAME unfixed defect would appear as
  // new AND write a false `resolved` line for the old id — re-firing the notifier every time an
  // unrelated hook gained a pin. Same drift, different pin counts, must be one identity.
  const twoPins = path.join(dir, 'two.json');
  fs.writeFileSync(twoPins, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { command: '/c/plugins/cache/mkt/context-mode/1.0.169/hooks/a.mjs' },
    { command: '/c/plugins/cache/mkt/superpowers/6.3.0/hooks/b.mjs' },
  ] }] } }));
  const one = runtime({ interpreterPaths: [], settingsFile: settings, installedPluginsFile: drifted })
    .findings.find(f => /none resolved/.test(f.symptom));
  const two = runtime({ interpreterPaths: [], settingsFile: twoPins, installedPluginsFile: drifted })
    .findings.find(f => /none resolved/.test(f.symptom));
  assert.equal(one.pinCount, 1);
  assert.equal(two.pinCount, 2);                       // the count survives, off the hashed surface
  assert.equal(fid(one), fid(two), 'pin count must not change finding identity');
});

// settings.json is only HALF this check's world; an early return would discard the other half.
test('unreadable settings still reports the interpreter chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-half-'));
  const dangling = path.join(dir, 'node');
  fs.symlinkSync(path.join(dir, 'gone'), dangling);
  const r = runtime({ interpreterPaths: [dangling], settingsFile: path.join(dir, 'nope.json') });
  assert.equal(r.inspected, 1);
  assert.match(r.findings[0].symptom, /dangling symlink/);
  assert.ok(r.findings.some(f => /settings unreadable/.test(f.symptom)));
});
