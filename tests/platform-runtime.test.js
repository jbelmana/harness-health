const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { defaultInterpreters } = require('../checks/runtime.js');
const selector = path.join(__dirname, '../lib/shell-runtime.sh');
function run(env) {
  return spawnSync('/bin/bash', ['-c', '. "$1"; printf "%s" "$NODE_BIN"', 'probe', selector], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
}
test('explicit absolute node executable works; invalid selection refuses early', () => {
  assert.equal(run({ HH_NODE_BIN: process.execPath }).stdout, process.execPath);
  for (const node of ['node', '/missing/node', '/tmp/node;echo bad']) {
    const r = run({ HH_NODE_BIN: node }); assert.equal(r.status, 78); assert.equal(r.stdout, '');
  }
});
test('Linux defaults follow native executable and PATH while Mac pins remain unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-platform-'));
  fs.writeFileSync(path.join(root, 'npm'), 'fixture'); fs.writeFileSync(path.join(root, 'npx'), 'fixture');
  assert.deepEqual(defaultInterpreters('linux', '/node-bin/node', root), ['/node-bin/node', `${root}/npm`, `${root}/npx`]);
  assert.deepEqual(defaultInterpreters('darwin', '/other/node', root), ['/opt/homebrew/bin/node', '/opt/homebrew/bin/npm', '/opt/homebrew/bin/npx']);
  fs.rmSync(root, { recursive: true });
});
test('shell default keeps Darwin pin and discovers Linux node before restricting PATH', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-shell-'));
  for (const name of ['dirname', 'node']) fs.symlinkSync(name === 'node' ? process.execPath : '/usr/bin/dirname', path.join(root, name));
  const uname = path.join(root, 'uname');
  fs.writeFileSync(uname, '#!/bin/sh\necho Linux\n', { mode: 0o755 });
  const linux = run({ HH_NODE_BIN: '', PATH: root });
  assert.equal(linux.status, 0, linux.stderr); assert.equal(linux.stdout, path.join(root, 'node'));
  fs.writeFileSync(uname, '#!/bin/sh\necho Darwin\n');
  const mac = run({ HH_NODE_BIN: '', PATH: root });
  if (fs.existsSync('/opt/homebrew/bin/node')) assert.equal(mac.stdout, '/opt/homebrew/bin/node');
  else assert.equal(mac.status, 78);
  fs.rmSync(root, { recursive: true });
});
test('both portable rails execute isolated fixture runners and preserve exit status', () => {
  for (const [script, runner] of [['sentinel.sh', 'bin/run-checks.js'], ['closeout-truth-weekly.sh', 'tier2/closeout-truth.js']]) {
    for (const expected of [0, 42]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-rail-'));
      for (const dir of ['bin', 'lib', 'tier2']) fs.mkdirSync(path.join(root, dir));
      fs.copyFileSync(selector, path.join(root, 'lib/shell-runtime.sh'));
      fs.copyFileSync(path.join(__dirname, '../bin', script), path.join(root, 'bin', script));
      fs.writeFileSync(path.join(root, runner), `require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'ran'))}, 'fixture'); process.exitCode=${expected};`);
      const r = spawnSync('/bin/bash', [path.join(root, 'bin', script), '--no-notify'], {
        env: { ...process.env, HH_NODE_BIN: process.execPath }, encoding: 'utf8', timeout: 5000,
      });
      assert.equal(r.status, expected, r.stderr); assert.ok(fs.existsSync(path.join(root, 'ran')));
      fs.rmSync(root, { recursive: true });
    }
  }
});
