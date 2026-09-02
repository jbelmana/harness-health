const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { auditHookCommands } = require('../checks/hooks.js');

const NODE = process.execPath;
function tmp(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-hooks-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(d, name), body);
  return d;
}

test('missing interpreter, missing target, unparseable target are findings', () => {
  const cmds = [
    '/no/such/node /tmp/x.js',                       // interpreter missing
    `/opt/homebrew/bin/node /no/such/target.js`,      // target missing
  ];
  const r = auditHookCommands(cmds, { smokeExec: [] });
  assert.equal(r.inspected, 2);
  assert.ok(r.findings.some(f => /interpreter not found/.test(f.symptom)));
  assert.ok(r.findings.some(f => /target not found/.test(f.symptom)));
});

test('a healthy quoted command produces no findings', () => {
  const d = tmp({ 'ok.js': 'const a = 1;\n' });
  const r = auditHookCommands([`"${NODE}" "${d}/ok.js" --quiet`], { smokeExec: [] });
  assert.deepEqual(r.findings, []);
  assert.equal(r.inspected, 1);
});

test('broken .js and broken .mjs are syntax-load failures', () => {
  const d = tmp({ 'bad.js': 'function f( {\n', 'bad.mjs': 'export const a = ;\n' });
  const r = auditHookCommands([`${NODE} ${d}/bad.js`, `${NODE} ${d}/bad.mjs`], { smokeExec: [] });
  assert.equal(r.findings.length, 2);
  for (const f of r.findings) {
    assert.match(f.symptom, /^syntax-load failed: /);
    assert.equal(f.severity, 'red');
  }
});

test('valid .mjs (esm + top-level await) syntax-loads clean', () => {
  const d = tmp({ 'ok.mjs': 'export const a = 1;\nawait Promise.resolve();\n' });
  assert.deepEqual(auditHookCommands([`${NODE} ${d}/ok.mjs`], { smokeExec: [] }).findings, []);
});

test('syntax-load uses the interpreter the hook itself names', (t) => {
  // The mise-pinned node is a separate binary that may drift a major version from this
  // process's; a hook is judged by the node it actually runs under, not by the checker's.
  const shim = path.join(os.homedir(), '.local/share/mise/shims/node');
  const d = tmp({ 'bad.js': 'function f( {\n', 'ok.sh': 'echo hi\n' });
  // zsh-invoked .sh is checked by zsh, never judged against bash's grammar.
  assert.deepEqual(auditHookCommands([`zsh ${d}/ok.sh`], { smokeExec: [] }).findings, []);
  // Explicit skip, never a silent pass: guarding assertions behind existsSync on a
  // machine-absolute path means the test goes green having verified nothing if it moves.
  if (!fs.existsSync(shim)) return t.skip(`mise shim absent at ${shim} — node-family case unverified`);
  const r = auditHookCommands([`"${shim}" "${d}/bad.js"`], { smokeExec: [] });
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0].symptom, /^syntax-load failed: /);
});

test('smoke-exec escalates to SIGKILL: a SIGTERM-trapping hook cannot hang the run', () => {
  // Without killSignal SIGKILL, node signals once and never escalates: measured, a trapping
  // child outlived a 2s timeout by 107s and died only when killed by hand.
  const d = tmp({ 'probe.js': "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);\n" });
  const t0 = Date.now();
  const r = auditHookCommands([`${NODE} ${d}/probe.js`], { smokeExec: ['probe.js'], smokeTimeoutMs: 1000 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 8000, `smoke-exec must be bounded by its timeout, took ${elapsed}ms`);
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0].symptom, /smoke-exec failed: timeout 1000ms/);
});

test('timeout with a live grandchild is a timeout, never "exit 0"', () => {
  // The child exits 0 but a detached grandchild holds the stdio pipes: spawnSync throws
  // ETIMEDOUT carrying status 0, so a status-first test reports a "failure" that exited fine.
  const d = tmp({
    'probe.js': "const{spawn}=require('child_process');"
      // 2000ms, not 30000: the grandchild outlives the 300ms probe budget either way, and a 30s
      // sleeper left one node process per run alive for half a minute after the suite exited.
      + "spawn(process.execPath,['-e','setTimeout(()=>{},2000)'],{detached:true,stdio:'inherit'}).unref();"
      + 'process.exit(0);\n',
  });
  const r = auditHookCommands([`${NODE} ${d}/probe.js`], { smokeExec: ['probe.js'], smokeTimeoutMs: 1000 });
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0].symptom, /smoke-exec failed: timeout 1000ms/);
  assert.doesNotMatch(r.findings[0].symptom, /exit 0/);
});

test('a flag ending in .js is never mistaken for the target', () => {
  const d = tmp({ 'pre.js': 'const a=1;\n', 'hook.js': 'function f( {\n' });
  const r = auditHookCommands([`${NODE} --require=${d}/pre.js ${d}/hook.js`], { smokeExec: [] });
  assert.equal(r.findings.length, 1);
  // The finding must be about the HOOK, not the (existing) --require file.
  assert.equal(r.findings[0].path, `${d}/hook.js`);
  assert.match(r.findings[0].symptom, /^syntax-load failed: /);
});

test('leading env assignments are not the interpreter, and reach the smoke env', () => {
  const d = tmp({ 'probe.js': 'process.exit(process.env.HH_FIXTURE_VAR==="1"?0:5);\n' });
  const r = auditHookCommands([`HH_FIXTURE_VAR=1 ${NODE} ${d}/probe.js`], { smokeExec: ['probe.js'] });
  assert.deepEqual(r.findings, []);
  const bare = auditHookCommands([`FOO=1 /no/such/node ${d}/probe.js`], { smokeExec: [] });
  assert.ok(bare.findings.some(f => /interpreter not found/.test(f.symptom) && f.path === '/no/such/node'));
  assert.ok(!bare.findings.some(f => f.path === 'FOO=1'));
});

// An assignment with an EMPTY right-hand side is still an assignment. install.sh emits exactly this
// shape — a mirror root deliberately left blank so the stage stays off — and if the parser took
// `NAME=` for argv0 the wired hook would self-red as "interpreter not found" the moment an operator
// pasted the snippet. The snippet and this parser are coupled, so the coupling gets a test.
test('an assignment with an empty value is skipped, not mistaken for the interpreter', () => {
  const d = tmp({ 'probe.js': 'process.exit(0);\n' });
  const r = auditHookCommands([`HH_HOOK_ROOT=/x HH_MIRROR_ROOT= ${NODE} ${d}/probe.js`], { smokeExec: [] });
  assert.deepEqual(r.findings, [], JSON.stringify(r.findings));
  assert.equal(r.inspected, 1);
});

test('unexpanded $VAR and ~ paths are yellow, not a false "target not found"', () => {
  const cases = ['$CLAUDE_PROJECT_DIR/hooks/x.js', '~/.claude/hooks/x.js', '"${CLAUDE_PROJECT_DIR}/x.js"'];
  for (const tok of cases) {
    const r = auditHookCommands([`${NODE} ${tok}`], { smokeExec: [] });
    assert.equal(r.inspected, 1);
    assert.equal(r.findings.length, 1, `expected exactly one finding for ${tok}`);
    assert.equal(r.findings[0].severity, 'yellow');
    assert.match(r.findings[0].symptom, /unexpanded path — manual review/);
  }
  // An unexpanded INTERPRETER is the same class of false red.
  const r = auditHookCommands(['$MISE_NODE /tmp/x.js'], { smokeExec: [] });
  assert.ok(r.findings.some(f => f.severity === 'yellow' && /unexpanded path/.test(f.symptom)));
  assert.ok(!r.findings.some(f => /interpreter not found/.test(f.symptom)));
});

test('broken .sh and broken .py are syntax-load failures', () => {
  const d = tmp({ 'bad.sh': 'if [ -f x ]\nthen\n', 'bad.py': 'def f(:\n' });
  const r = auditHookCommands([`bash ${d}/bad.sh`, `/usr/bin/python3 ${d}/bad.py --quiet`], { smokeExec: [] });
  assert.equal(r.findings.length, 2);
  for (const f of r.findings) assert.match(f.symptom, /^syntax-load failed: /);
});

test('py_compile leaves no __pycache__ beside the source', () => {
  const d = tmp({ 'ok.py': 'x = 1\n' });
  assert.deepEqual(auditHookCommands([`/usr/bin/python3 ${d}/ok.py`], { smokeExec: [] }).findings, []);
  assert.equal(fs.existsSync(path.join(d, '__pycache__')), false);
});

test('bare interpreter resolves under bare PATH, not under login PATH', () => {
  const d = tmp({ 'ok.sh': 'echo hi\n' });
  // `bash` lives in /bin -> resolvable; `node` lives in /opt/homebrew/bin -> invisible to a
  // hook launched with a plain env, which is exactly the rot this check exists to catch.
  assert.deepEqual(auditHookCommands([`bash ${d}/ok.sh`], { smokeExec: [] }).findings, []);
  const r = auditHookCommands([`node ${d}/ok.sh`], { smokeExec: [] });
  assert.ok(r.findings.some(f => /interpreter not found/.test(f.symptom)));
});

test('allowlisted hook is fully executed: fixture on stdin, smoke env, own args, exit 0', () => {
  const d = tmp({
    'probe.js': 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{'
      + 'const p=JSON.parse(d);'
      + 'process.exit(p.session_id==="smoke-test"&&p.hook_event_name==="SessionStart"'
      + '&&process.env.HARNESS_HEALTH_SMOKE==="1"&&process.argv[2]==="--quiet"?0:9);});',
  });
  const r = auditHookCommands([`${NODE} ${d}/probe.js --quiet`], { smokeExec: ['probe.js'] });
  assert.deepEqual(r.findings, []);
});

test('smoke-exec preserves author argv order, including pre-target interpreter flags', () => {
  // `--title` is consumed by node, so it must NOT reach the script as argv[2]; reordering the
  // target to the front would hand it over and silently smoke a different program.
  const d = tmp({ 'probe.js': 'process.exit(process.argv[2]===undefined?0:4);\n' });
  const r = auditHookCommands([`${NODE} --title=hh ${d}/probe.js`], { smokeExec: ['probe.js'] });
  assert.deepEqual(r.findings, []);
});

test('allowlisted hook exiting non-zero is a smoke-exec finding naming the code', () => {
  const d = tmp({ 'probe.js': 'process.exit(3);\n' });
  const r = auditHookCommands([`${NODE} ${d}/probe.js`], { smokeExec: ['probe.js'] });
  assert.equal(r.findings.length, 1);
  assert.match(r.findings[0].symptom, /smoke-exec failed: exit 3/);
});

test('an allowlisted basename absent from the commands matches nothing', () => {
  const d = tmp({ 'probe.js': 'process.exit(3);\n' });
  const r = auditHookCommands([`${NODE} ${d}/probe.js`], { smokeExec: ['harness-health-check.js'] });
  assert.deepEqual(r.findings, []);
});

test('conditional shell command is inspected, argv[0] only, no target claims', () => {
  const guard = "if [ -f '/no/such/hook.sh' ]; then /bin/sh '/no/such/hook.sh'; fi";
  const r = auditHookCommands([guard], { smokeExec: [] });
  assert.equal(r.inspected, 1);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'yellow');
  assert.match(r.findings[0].symptom, /complex command — manual review/);
  assert.ok(!r.findings.some(f => /target not found/.test(f.symptom)));
});

test('an assignment-only command names its real text, never the string "undefined"', () => {
  // A truncated edit ("NODE_OPTIONS=--x" with the rest deleted) runs the assignment loop off the
  // end of the token list. argv0 was then undefined and the red carried `path: "undefined"` — a
  // string that matches nothing in settings.json, sending the operator after a hook that is not
  // there. The fallback names the token the operator can actually grep for.
  const r = auditHookCommands(['NODE_OPTIONS=--max-old-space-size=4096'], { smokeExec: [] });
  assert.equal(r.inspected, 1);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'red');
  assert.match(r.findings[0].symptom, /interpreter not found/);
  assert.equal(r.findings[0].path, 'NODE_OPTIONS=--max-old-space-size=4096');
  assert.notEqual(r.findings[0].path, 'undefined');
});

test('duplicate commands are inspected each time but reported once', () => {
  const cmds = ['/no/such/node /no/such/a.js', '/no/such/node /no/such/a.js'];
  const r = auditHookCommands(cmds, { smokeExec: [] });
  assert.equal(r.inspected, 2);
  assert.equal(r.findings.filter(f => /interpreter not found/.test(f.symptom)).length, 1);
});

test('unparseable settings.json is one red finding with inspected 1', () => {
  const d = tmp({ 'settings.json': '{ "hooks": ' });
  const r = require('../checks/hooks.js')({ settingsFile: path.join(d, 'settings.json') });
  assert.equal(r.inspected, 1);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'red');
  assert.match(r.findings[0].symptom, /settings unreadable/);
});

test('check() walks every hooks.*[].hooks[].command', () => {
  const d = tmp({
    'settings.json': JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: '/no/such/node /a.js' }] }],
        Stop: [{ hooks: [{ type: 'command', command: '/no/such/other /b.js' }] }],
      },
    }),
  });
  const r = require('../checks/hooks.js')({ settingsFile: path.join(d, 'settings.json'), smokeExec: [] });
  assert.equal(r.inspected, 2);
  assert.equal(r.findings.filter(f => /interpreter not found/.test(f.symptom)).length, 2);
});
