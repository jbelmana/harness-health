'use strict';
const { execFileSync } = require('node:child_process');
// Only systemctl show is permitted. No status output, environments, logs or control verbs.
module.exports = function localServices(units, exec = execFileSync) {
  const findings = []; let inspected = 0;
  for (const scope of ['user', 'system']) {
    const selected = units.filter(u => u.scope === scope);
    if (!selected.length) continue;
    let blocks;
    try {
      const text = exec('/usr/bin/systemctl', [...(scope === 'user' ? ['--user'] : []),
        'show', '--no-pager', '--property=Id,LoadState,ActiveState,SubState,Result',
        '--', ...selected.map(u => u.name)], { encoding: 'utf8', timeout: 2000,
        killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
      blocks = String(text).trim().split(/\n\s*\n/).map(block => Object.fromEntries(
        block.split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])));
    } catch {
      inspected += selected.length;
      findings.push({ severity: 'red', path: `systemctl:${scope}`, symptom: 'read-only service query unavailable; selected services unverified' });
      continue;
    }
    for (const unit of selected) {
      inspected++;
      const row = blocks.find(b => b.Id === unit.name);
      const ref = `systemctl:${scope}:${unit.name}`;
      if (!row || row.LoadState !== 'loaded' || !row.ActiveState) {
        findings.push({ severity: 'red', path: ref, symptom: 'selected service missing, not loaded, or response incomplete' });
      } else if (row.ActiveState === 'failed') {
        findings.push({ severity: 'red', path: ref, symptom: 'service state is failed; cause and recovery are outside this read-only check' });
      } else if (row.ActiveState !== 'active') {
        findings.push({ severity: 'yellow', path: ref, symptom: 'service is not active; may be intentionally parked, inference/readiness untested' });
      }
    }
  }
  return { inspected, findings };
};
