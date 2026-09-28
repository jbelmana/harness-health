'use strict';
// Detached worker: exit status plus fresh output evidence, never an attempt-as-success.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
function write(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function evidence(root, leg) {
  const dir = path.join(root, 'state', 'pending-mirror');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith(`-${leg === 'session' ? 'session' : 'closeout-truth'}.md`)).map(n => path.join(dir, n)) : [];
  if (leg === 'session') files.push(path.join(root, 'state', 'heartbeat.json'));
  return files.filter(f => fs.existsSync(f)).map(file => ({ file, mtime: fs.statSync(file).mtimeMs,
    hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }));
}
function announce(text) {
  const line = `HARNESS-HEALTH UNAVAILABLE: ${text}\n`;
  process.stdout.write(line); process.stderr.write(line);
}
function schedule(root, shell, leg, debounce) {
  const state = path.join(root, 'state');
  const script = path.join(root, 'bin', leg === 'session' ? 'sentinel.sh' : 'closeout-truth-weekly.sh');
  const receipt = path.join(state, `${leg}-receipt.json`);
  const stamp = path.join(state, `last-${leg}-run`); // legacy attempt throttle only
  fs.mkdirSync(state, { recursive: true });
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) {
    write(receipt, { status: 'unavailable', reason: 'script_missing', leg, checked_at: new Date().toISOString() });
    announce(`${leg}: script missing; set HH_HOOK_ROOT to a validated installation`);
    return;
  }
  try {
    const previous = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    if (['failed', 'unverified', 'unavailable'].includes(previous.status)) announce(`${leg}: previous run ${previous.status} (${previous.reason})`);
    if (previous.status === 'running' && Date.now() - previous.started_ms > 360000) announce(`${leg}: last attempt has no completion receipt`);
  } catch {
    if (fs.existsSync(receipt)) announce(`${leg}: completion receipt unreadable`);
  }
  let last = 0;
  try { last = Number(fs.readFileSync(stamp, 'utf8')) || 0; } catch { /* first attempt */ }
  if (Date.now() - last < debounce) return;
  const job = { root, shell, leg, script, receipt, id: randomUUID(), started_ms: Date.now() };
  write(receipt, { status: 'running', attempt_id: job.id, leg, started_ms: job.started_ms });
  fs.writeFileSync(stamp, String(job.started_ms));
  write(path.join(state, `${leg}-attempt.json`), { attempt_id: job.id, started_ms: job.started_ms, leg });
  try { fs.accessSync(shell, fs.constants.X_OK); } catch {
    write(receipt, { status: 'failed', reason: 'child_spawn_failed', attempt_id: job.id, leg });
    announce(`${leg}: child interpreter unavailable`);
    return;
  }
  const child = spawn(process.execPath, [__filename, '--worker', JSON.stringify(job)], { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    write(receipt, { status: 'failed', reason: 'worker_spawn_failed', attempt_id: job.id, leg });
    announce(`${leg}: worker spawn failed`);
  });
  child.unref();
}
function worker(job) {
  let before;
  try { before = evidence(job.root, job.leg); } catch { before = []; }
  const child = spawn(job.shell, [job.script, ...(job.leg === 'session' ? ['--leg=session'] : [])], { stdio: 'ignore', detached: true,
    env: { ...process.env, HH_NODE_BIN: process.execPath } });
  let done = false;
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 330000);
  function finish(code, reason) {
    if (done) return; done = true; clearTimeout(timer);
    let status = 'failed'; let proof = [];
    if (code === 0) {
      try {
        proof = evidence(job.root, job.leg).filter(a => a.mtime >= job.started_ms &&
          !before.some(b => a.file === b.file && a.hash === b.hash));
        const report = proof.some(a => a.file.endsWith('.md'));
        let heartbeat = job.leg !== 'session';
        if (!heartbeat && proof.some(a => a.file.endsWith('/heartbeat.json'))) {
          const hb = JSON.parse(fs.readFileSync(path.join(job.root, 'state', 'heartbeat.json'), 'utf8'));
          heartbeat = hb.leg === 'session' && Date.parse(hb.ts) >= job.started_ms;
        }
        status = report && heartbeat ? 'completed' : 'unverified';
        reason = status === 'completed' ? 'fresh_output_and_exit_zero' : 'fresh_output_missing';
      } catch { status = 'unverified'; reason = 'output_unreadable'; }
    }
    // A stale worker may not overwrite a later attempt's receipt.
    const current = JSON.parse(fs.readFileSync(job.receipt, 'utf8'));
    if (current.attempt_id !== job.id) return;
    const result = { status, reason, leg: job.leg, attempt_id: job.id, exit_code: code,
      started_ms: job.started_ms, finished_at: new Date().toISOString(), evidence: proof };
    write(job.receipt, result);
    if (status === 'completed') write(path.join(job.root, 'state', `${job.leg}-succeeded.json`), result);
  }
  child.on('error', () => finish(null, 'child_spawn_failed'));
  child.on('close', (code, signal) => finish(code, signal ? 'child_signalled' : 'child_exit_nonzero'));
}
if (require.main === module && process.argv[2] === '--worker') {
  try { worker(JSON.parse(process.argv[3])); } catch { process.exitCode = 1; }
}
module.exports = { schedule };
