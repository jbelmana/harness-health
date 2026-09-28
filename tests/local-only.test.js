const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const localServices = require('../checks/local-services.js');
const ROOT = path.join(__dirname, '..');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-local-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = path.join(root, 'settings.json'); fs.writeFileSync(settings, '{}');
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ mode: 'linux-local-only', interpreterPaths: [process.execPath],
    files: [{ path: settings, kind: 'json' }], units: [{ scope: 'user', name: 'example.service' }],
    smokeExec: ['forbidden.js'], webhookUrl: 'https://never.invalid', repos: [{ path: '/forbidden' }] }));
  const guard = path.join(root, 'guard.cjs');
  fs.writeFileSync(guard, `const cp=require('node:child_process'); const Module=require('node:module');
    const load=Module._load; Module._load=function(id,...a) {
      if (/notify|registry|checks\\/hooks/.test(id)) throw Error('forbidden module'); return load.call(this,id,...a);
    };
    const original=cp.execFileSync;
    cp.execFileSync=function(bin,args,opts) {
      if(bin===process.execPath) return original(bin,args,opts);
      if(bin!=='/usr/bin/systemctl'||!args.includes('show')||args.some(a=>['start','restart','stop'].includes(a))) throw Error('forbidden command');
      return 'Id=example.service\\nLoadState=loaded\\nActiveState=active\\nSubState=running\\nResult=success\\n';
    }; cp.spawn=()=>{throw Error('forbidden spawn')}; global.fetch=()=>{throw Error('forbidden fetch')};`);
  return { root, config, settings, env: { ...process.env, HH_CONFIG: config, HH_STATE: path.join(root, 'evidence'),
    HH_HOOK_ROOT: ROOT, HH_LOCAL_ONLY: '1', HH_MIRROR_ROOT: path.join(root, 'forbidden-mirror'),
    NODE_OPTIONS: `--require=${guard}` } };
}
test('local runner produces PARTIAL evidence without loading/actioning external stages', t => {
  const w = fixture(t);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/run-checks.js'), '--local-only'], { env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /PARTIAL/);
  const proof = JSON.parse(fs.readFileSync(path.join(w.env.HH_STATE, 'local-only.json')));
  assert.equal(proof.status, 'PARTIAL'); assert.equal(proof.inspected, 3);
  assert.deepEqual(proof.external_actions, []); assert.ok(proof.unsupported.length > 0);
  assert.deepEqual(fs.readdirSync(w.env.HH_STATE).sort(), ['local-only.json', 'local-only.md']);
  assert.ok(!fs.existsSync(w.env.HH_MIRROR_ROOT));
});
test('installed hook local-only dispatch returns before weekly/mirror/full checks', t => {
  const w = fixture(t);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/harness-health-check.js')], { env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 0); assert.match(r.stdout, /PARTIAL/);
  assert.ok(!fs.existsSync(w.env.HH_MIRROR_ROOT));
});
test('local-only refuses absent/fictional config, invalid units, and promotion flags', t => {
  const w = fixture(t);
  for (const [env, args] of [[{ ...w.env, HH_CONFIG: '' }, ['--local-only']],
    [{ ...w.env, HH_CONFIG: '/tmp/config.example.json' }, ['--local-only']],
    [w.env, ['--local-only', '--promote']]]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/run-checks.js'), ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 78); assert.match(r.stdout, /UNAVAILABLE/);
  }
  const c = JSON.parse(fs.readFileSync(w.config)); c.units[0].name = '--restart'; fs.writeFileSync(w.config, JSON.stringify(c));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/run-checks.js'), '--local-only'], { env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 78); assert.ok(!fs.existsSync(w.env.HH_STATE));
});
test('service probe treats inactive as availability warning and failed/missing as red', () => {
  for (const [state, severity] of [['inactive', 'yellow'], ['failed', 'red']]) {
    const result = localServices([{ scope: 'system', name: 'ollama.service' }], (bin, args) => {
      assert.equal(bin, '/usr/bin/systemctl'); assert.equal(args[0], 'show');
      return `Id=ollama.service\nLoadState=loaded\nActiveState=${state}\n`;
    });
    assert.equal(result.findings[0].severity, severity);
  }
  assert.equal(localServices([{ scope: 'user', name: 'missing.service' }], () => '').findings[0].severity, 'red');
  assert.equal(localServices([{ scope: 'user', name: 'x.service' }], () => { throw Error('private failure'); }).findings[0].severity, 'red');
});
test('invalid selected JSON returns red without disclosing its content', t => {
  const w = fixture(t); fs.writeFileSync(w.settings, 'DO-NOT-EXPORT-THIS');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/run-checks.js'), '--local-only'], { env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 2); const proof = fs.readFileSync(path.join(w.env.HH_STATE, 'local-only.json'), 'utf8');
  assert.ok(!proof.includes('DO-NOT-EXPORT-THIS')); assert.match(r.stdout, /PARTIAL/);
});
test('a mistyped local-only hook switch never falls back to full side effects', t => {
  const w = fixture(t);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/harness-health-check.js')], {
    env: { ...w.env, HH_LOCAL_ONLY: 'true' }, encoding: 'utf8',
  });
  assert.match(r.stdout, /refusing full-mode fallback/); assert.ok(!fs.existsSync(w.env.HH_STATE));
});
