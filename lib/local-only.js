'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { runCheck } = require('./contract.js');
const { symlinkChain } = require('../checks/runtime.js');
const localServices = require('../checks/local-services.js');
const UNSUPPORTED = ['model inference and provider authentication', 'all unlisted runtime/account homes and services',
  'hook execution and skill behavior', 'repository/mirror/manifest integrity', 'launchd and full fleet coverage',
  'weekly closeout and remote claims', 'notifications and publication', 'public output quality'];
function valid(config) {
  const absolute = p => typeof p === 'string' && path.isAbsolute(p);
  return config && config.mode === 'linux-local-only' && Array.isArray(config.interpreterPaths) &&
    config.interpreterPaths.length > 0 && config.interpreterPaths.length <= 20 && config.interpreterPaths.every(absolute) &&
    Array.isArray(config.files) && config.files.length > 0 && config.files.length <= 50 &&
    config.files.every(f => f && absolute(f.path) && ['json', 'file'].includes(f.kind)) &&
    Array.isArray(config.units) && config.units.length > 0 && config.units.length <= 20 &&
    config.units.every(u => u && ['system', 'user'].includes(u.scope) &&
      /^[A-Za-z0-9_@.-]+\.(service|timer)$/.test(u.name) && !u.name.startsWith('-')) &&
    new Set(config.units.map(u => `${u.scope}:${u.name}`)).size === config.units.length;
}
function inspectFiles(files) {
  const findings = [];
  for (const f of files) {
    try {
      const st = fs.statSync(f.path);
      if (!st.isFile() || st.size > 2097152) throw new Error('bounded file required');
      const content = fs.readFileSync(f.path, 'utf8');
      if (f.kind === 'json') {
        const parsed = JSON.parse(content);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
      }
    } catch {
      findings.push({ severity: 'red', path: f.path, symptom: 'selected configuration/instruction file unavailable, oversized, or invalid for its declared format' });
    }
  }
  return { inspected: files.length, findings };
}
function run(argv, env = process.env, services = localServices) {
  // Reject example/default selection and unrelated action flags before reading any roster.
  if (process.platform !== 'linux' || argv.length !== 1 || argv[0] !== '--local-only' ||
      !env.HH_CONFIG || !path.isAbsolute(env.HH_CONFIG) || path.basename(env.HH_CONFIG) === 'config.example.json' ||
      !env.HH_STATE || !path.isAbsolute(env.HH_STATE)) {
    process.stdout.write('HARNESS-HEALTH UNAVAILABLE: local-only requires Linux, explicit HH_CONFIG/HH_STATE, and no other action flags\n');
    return 78;
  }
  let config;
  try { config = JSON.parse(fs.readFileSync(env.HH_CONFIG, 'utf8')); } catch {}
  if (!valid(config)) {
    process.stdout.write('HARNESS-HEALTH UNAVAILABLE: invalid explicit linux-local-only roster\n'); return 78;
  }
  const results = [runCheck('runtime-paths', () => symlinkChain(config.interpreterPaths)),
    runCheck('selected-files', () => inspectFiles(config.files)),
    runCheck('selected-service-availability', () => services(config.units))];
  const red = results.flatMap(r => r.findings).filter(f => f.severity === 'red').length;
  const yellow = results.flatMap(r => r.findings).filter(f => f.severity === 'yellow').length;
  const result = { schema_version: 1, mode: config.mode, status: 'PARTIAL', observed_at: new Date().toISOString(),
    config_source: env.HH_CONFIG, inspected: results.reduce((n, r) => n + r.inspected, 0), results,
    unsupported: UNSUPPORTED, external_actions: [], live_state_mutations: [],
    note: 'File/path and selected service observations only. Active process is not successful inference. Findings do not authorize repair.' };
  // Evidence output only: no registry reconciliation, heartbeat, mirror or notification.
  fs.mkdirSync(env.HH_STATE, { recursive: true, mode: 0o700 });
  const file = path.join(env.HH_STATE, 'local-only.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file);
  const lines = ['# Local Linux health — PARTIAL', '', result.note, '', `Observed: ${result.observed_at}`,
    `Inspected: ${result.inspected}; red findings: ${red}`, '', '| Check | Result | Inspected |', '|---|---|---|',
    ...results.map(r => `| ${r.check} | ${r.status} | ${r.inspected} |`), '', '## Findings',
    ...results.flatMap(r => r.findings.map(f => `- ${f.severity}: ${f.path} — ${f.symptom}`)),
    '', '## Not covered', ...UNSUPPORTED.map(s => `- ${s}`), ''];
  fs.writeFileSync(path.join(env.HH_STATE, 'local-only.md'), lines.join('\n'), { mode: 0o600 });
  process.stdout.write(`HARNESS-HEALTH PARTIAL: ${result.inspected} local items inspected; ${red} red, ${yellow} warning findings. Evidence: ${file}\n`);
  return red ? 2 : 0;
}
module.exports = { run, valid, inspectFiles, UNSUPPORTED };
