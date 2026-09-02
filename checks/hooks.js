'use strict';
// Hook integrity: every wired hook still RESOLVES, LOADS, and — where the allowlist says it
// is safe — RUNS. Rot classes, each named exactly by its symptom: interpreter not found ·
// target not found · syntax-load failed · smoke-exec failed · unexpanded path.
//
// Bare-PATH (design spec §disciplines): a bare `node` argv[0] resolves fine in the operator's login
// zsh (mise + /opt/homebrew on PATH) and not at all in the plain environment the harness
// hands a hook, so checking under the login PATH reports green on a hook dead for weeks.
//
// Every subprocess is execFileSync with an ARGV ARRAY — settings.json is writable by any
// plugin installer, and a shell would turn a hostile filename into execution.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const BARE_PATH = ['/usr/bin', '/bin'];
const TARGET_RE = /\.(js|mjs|cjs|sh|py)$/;
// Conditional/pipeline shell: argv[0] of `if [ -f x ] && …` is the keyword `if`, not a
// program, so these bail out after the argv[0] probe instead of pretending a regex is a
// shell parser. ASSIGN: leading `FOO=1 node x.js` is shell syntax, not the interpreter.
// UNEXPANDED: a shell would expand `$CLAUDE_PROJECT_DIR/x.js` and `~/x.js`; we do not, so
// "target not found" there would be a false red about a file that is very likely present.
const META_RE = /[;|`]|&&|\$\(/;
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const UNEXPANDED_RE = /^~|\$/;
const SYNTAX_TIMEOUT = 5000;
const SMOKE_TIMEOUT = 10000;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'hook-stdin.json');
// py_compile writes bytecode next to the source by default, which would drop __pycache__
// dirs into ~/.claude/scripts — read as drift by the manifest check (T5). Redirect it.
const PYCACHE = path.join(os.tmpdir(), 'harness-health-pycache');
const CMD_KEY_MAX = 120;

// Whitespace split honouring '…' and "…" so quoted paths containing spaces stay one token.
function tokenize(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

// Absolute/relative paths must exist as given; a bare name must be findable under bare PATH.
function resolveExe(tok) {
  if (!tok) return null;
  if (tok.includes('/')) return fs.existsSync(tok) ? tok : null;
  for (const dir of BARE_PATH) {
    const p = path.join(dir, tok);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// code==='ETIMEDOUT' is the only reliable timeout marker, so it is tested FIRST, always.
// Measured: a SIGTERM-trapping child gives {code:ETIMEDOUT, signal:SIGKILL, status:null};
// a child that exits while a detached GRANDCHILD still holds the stdio pipes gives
// {code:ETIMEDOUT, signal:null, status:0} — which a status-first test reports as the
// self-contradictory "failed: exit 0".
function timedOut(e) { return !!(e && (e.code === 'ETIMEDOUT' || e.killed)); }

// "exit null" must never reach a symptom. Otherwise: the first stderr line naming an Error
// (node/python put the path on line 1), else line 1 (where bash writes its syntax error).
function detail(e, ms) {
  if (timedOut(e)) return `timeout ${ms}ms`;
  if (e && e.signal) return `killed by ${e.signal}`;
  const lines = String((e && e.stderr) || (e && e.message) || e).split('\n').map(s => s.trim()).filter(Boolean);
  return lines.find(l => /Error/.test(l)) || lines[0] || 'unknown failure';
}

// killSignal SIGKILL, not the SIGTERM default: node sends the timeout signal ONCE and never
// escalates, so a child that traps SIGTERM is never killed and the sentinel blocks forever.
// Measured: a trapping child survived a 2s timeout for 107s and only died when killed by hand.
function run(exe, args, extraEnv, timeout) {
  try {
    execFileSync(exe, args, {
      stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL', encoding: 'utf8',
      env: { ...process.env, ...(extraEnv || {}) },
    });
    return null;
  } catch (e) { return detail(e, timeout); }
}

// Parse-only load, run with the interpreter THE HOOK ITSELF NAMES when it is of the right
// family, else a fixed default. Judging a script by an interpreter it never runs under is how
// a checker reports green on real rot: mise pins a separate node that can drift a major
// version from this process's, and bash and zsh grammars differ. `node --check` covers
// .js/.cjs/.mjs — verified on node 24 (ESM + top-level await) and through the mise shim.
function syntaxLoad(target, exe, ms) {
  const family = exe ? path.basename(exe) : '';
  const own = want => (exe && want.test(family) ? exe : null);
  const ext = path.extname(target);
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
    return run(own(/^node$/) || process.execPath, ['--check', target], null, ms);
  }
  if (ext === '.sh') {
    return run((SHELLS.has(family) && exe) || '/bin/bash', ['-n', target], null, ms);
  }
  if (ext === '.py') {
    return run(own(/^python/) || '/usr/bin/python3', ['-m', 'py_compile', target],
      { PYTHONPYCACHEPREFIX: PYCACHE }, ms);
  }
  return null;
}

// Full execution — allowlist only. Side-effectful hooks (auto-commit, notifiers) are
// load-checked and never run; the allowlist is the whole safety boundary.
function smoke(exe, args, input, ms, assigns) {
  try {
    execFileSync(exe, args, {
      input, stdio: ['pipe', 'pipe', 'pipe'], timeout: ms, killSignal: 'SIGKILL', encoding: 'utf8',
      env: { ...process.env, ...assigns, HARNESS_HEALTH_SMOKE: '1' },
    });
    return null;
  } catch (e) {
    if (timedOut(e)) return `timeout ${ms}ms`;           // MUST precede the status test
    if (e && e.signal) return `killed by ${e.signal}`;
    return typeof e.status === 'number' ? `exit ${e.status}` : detail(e, ms);
  }
}

function auditOne(cmd, smokeSet, limits) {
  const findings = [];
  const push = (severity, p, symptom) => findings.push({ severity, path: p, symptom });
  const tokens = tokenize(cmd);
  // `FOO=1 node x.js`: assignments are shell syntax. Skipping them finds the real argv[0]
  // (they otherwise read as a missing interpreter); they are replayed into the smoke env so
  // a smoked hook sees the environment the harness would actually give it.
  let i = 0;
  while (i < tokens.length && ASSIGN_RE.test(tokens[i])) i++;
  const assigns = Object.fromEntries(tokens.slice(0, i).map(t => {
    const eq = t.indexOf('=');
    return [t.slice(0, eq), t.slice(eq + 1)];
  }));
  // `|| tokens[0]`: a command that is ONLY assignments (`FOO=1`, or a truncated edit of a real
  // hook) runs the while-loop off the end, leaving argv0 undefined — and the finding then reported
  // `path: "undefined"`, a string that matches nothing in settings.json and sends the operator
  // hunting for a hook that does not exist. Falling back to the first token names the real text.
  const argv0 = tokens[i] || tokens[0];
  const args = tokens.slice(i + 1);
  const complex = META_RE.test(cmd);
  const exe = UNEXPANDED_RE.test(argv0 || '') ? null : resolveExe(argv0);
  // Complex wins the label: `$(which node) x.js` is command substitution, not an unexpanded
  // path, and only argv[0] is decidable without a real shell parser.
  if (complex) {
    if (!exe) push('yellow', cmd.slice(0, CMD_KEY_MAX), 'complex command — manual review');
    return findings;
  }
  if (UNEXPANDED_RE.test(argv0 || '')) push('yellow', String(argv0), 'unexpanded path — manual review');
  else if (!exe) push('red', String(argv0), 'interpreter not found');
  // Flags are never the target: `node --require=/abs/pre.js hook.js` ends its FLAG in .js, and
  // taking it would red an existing file as "target not found" while never checking the hook.
  const target = args.find(t => !t.startsWith('-') && TARGET_RE.test(t));
  if (!target) return findings;             // e.g. `node -e '…'` — nothing on disk to verify
  // Reported, never silently skipped — a silent skip is the vacuous pass this system forbids.
  if (UNEXPANDED_RE.test(target)) { push('yellow', target, 'unexpanded path — manual review'); return findings; }
  if (!fs.existsSync(target)) { push('red', target, 'target not found'); return findings; }
  const broken = syntaxLoad(target, exe, limits.syntax);
  if (broken) { push('red', target, `syntax-load failed: ${broken}`); return findings; }
  if (!exe || !smokeSet.has(path.basename(target))) return findings;
  // Read lazily: a missing fixture is a defect in THIS detector and deserves its own
  // symptom, not a crash that contract.js relabels "check crashed".
  let input;
  try { input = fs.readFileSync(FIXTURE); }
  catch { push('red', FIXTURE, 'smoke-exec fixture missing — allowlisted hook could not be exercised'); return findings; }
  // Author order verbatim. Reordering to put the target first would move an INTERPRETER flag
  // (`node --experimental-x hook.js`) after the script, where node hands it to the script as
  // argv instead of consuming it — a different program than the one the harness runs.
  const failed = smoke(exe, args, input, limits.smoke, assigns);
  if (failed) push('red', target, `smoke-exec failed: ${failed}`);
  return findings;
}

// inspected counts WIRED ENTRIES (53 on this machine), not distinct commands (40): a hook
// wired to eleven events is eleven things that can break. Findings memoize per command string
// so one rotted script is one finding — matching registry.js, which keys on path|symptom.
// Timeouts are the spec'd 5s/10s in production, overridable ONLY so the hang and ETIMEDOUT
// regressions can be exercised in ~1s instead of 20s of real waiting.
function auditHookCommands(commands, config) {
  const cfg = config || {};
  const smokeSet = new Set(cfg.smokeExec || []);
  const limits = { syntax: cfg.syntaxTimeoutMs || SYNTAX_TIMEOUT, smoke: cfg.smokeTimeoutMs || SMOKE_TIMEOUT };
  const seen = new Set();
  const findings = [];
  let inspected = 0;
  for (const cmd of commands || []) {
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    inspected++;
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    findings.push(...auditOne(cmd, smokeSet, limits));
  }
  return { inspected, findings };
}

// Synchronous by contract: runCheck() reads out.inspected directly (lib/contract.js).
function check(config) {
  const cfg = config || {};
  const file = cfg.settingsFile || path.join(os.homedir(), '.claude', 'settings.json');
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // Unreadable settings means EVERY hook is unverifiable. inspected=1 keeps this out of
    // contract.js's vacuous-pass branch so the real cause is reported, not "inspected zero".
    const first = String((e && e.message) || e).split('\n')[0];
    return { inspected: 1, findings: [{ severity: 'red', path: file, symptom: `settings unreadable — ${first}` }] };
  }
  const commands = [];
  for (const matchers of Object.values((settings && settings.hooks) || {})) {
    for (const m of matchers || []) {
      for (const h of (m && m.hooks) || []) if (h && typeof h.command === 'string') commands.push(h.command);
    }
  }
  return auditHookCommands(commands, cfg);
}

module.exports = check;
module.exports.check = check;
module.exports.auditHookCommands = auditHookCommands;
module.exports.tokenize = tokenize;
module.exports.resolveExe = resolveExe;
