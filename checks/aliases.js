'use strict';
// aliases — declared symlinks must still BE symlinks.
//
// WHY THIS EXISTS: a workspace commit turned docs/found-issues.md and its archive
// twin into relative symlinks pointing at the canonical copies in the skill-packs repo, so one
// ledger serves both trees. Days later the active one had silently reverted to a REGULAR FILE.
// Nothing failed. Both paths still opened, still parsed, still appended — they were simply two
// different files by then, and the workspace copy accumulated three entries the canonical never
// received. It surfaced a day later only because someone diffed them by hand, and a naive
// `git checkout` of the symlink would have destroyed all three.
//
// That is the whole defect class: an alias that loses its alias-ness keeps WORKING, so every
// content-level probe reports green while the two views quietly fork. The only cheap tell is the
// inode TYPE, which is why this check asserts on lstat and never on content.
//
// SAFE ON THE LAUNCHD LEG, unlike repos/skills-lint/two-homes. Those are session-only because
// readdir() on a TCC-protected ~/Desktop BLOCKS FOREVER under launchd (bin/run-checks.js §MEASURED).
// lstat() is not readdir: it succeeds under TCC. This check only ever lstats paths named
// explicitly in config, and walks no directory, so it costs one syscall per declared alias.
const fs = require('node:fs');
const path = require('node:path');

function finding(severity, p, symptom) { return { severity, path: p, symptom }; }

// One declared alias, one verdict. Every failure direction is RED: a declared alias is a
// deliberate structural claim, and each way of breaking it silently forks a file someone believed
// was shared.
function checkAlias(row) {
  const p = row && row.path;
  if (!p) return finding('red', String(row && row.target || 'alias'), 'alias row has no path — config defect, this alias is policed by nothing');
  const target = row.target;

  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return finding('red', p, 'declared alias is missing entirely — the canonical copy is now reachable under only one name');
  }

  if (!st.isSymbolicLink()) {
    const kind = st.isDirectory() ? 'directory' : 'regular file';
    return finding('red', p,
      `declared alias is a ${kind}, not a symlink — it still reads and writes fine, so both copies drift apart silently until someone diffs them by hand`);
  }

  let actual;
  try { actual = fs.readlinkSync(p); } catch {
    return finding('red', p, 'symlink exists but its target is unreadable — alias state unknown this run');
  }

  // Compared LITERALLY, not resolved. That commit chose RELATIVE targets on purpose so the pair
  // survives a clone under a different parent; silently accepting an absolute path that happens to
  // resolve to the same inode today would let that decision rot away unnoticed.
  if (target && actual !== target) {
    return finding('red', p, `alias points at "${actual}" but is declared as "${target}" — one of the two is wrong and both look healthy`);
  }

  // existsSync FOLLOWS the link, so this is the dangling-target probe.
  if (!fs.existsSync(p)) {
    return finding('red', p, `alias is dangling (→ ${actual}) — every read through this name fails and the canonical copy is orphaned`);
  }

  return null;
}

module.exports = function aliases(config) {
  const rows = (config && config.aliases) || [];
  if (!rows.length) {
    // Said OUT LOUD rather than passing on an empty roster: a check that policed nothing and
    // reported green is precisely the silent-pass lib/contract.js exists to forbid.
    return { inspected: 1, findings: [finding('yellow', 'aliases',
      'no aliases declared — this check is inert; declare the symlinks it should police, or drop it from the leg roster')] };
  }
  const findings = [];
  for (const row of rows) {
    const f = checkAlias(row);
    if (f) findings.push(f);
  }
  return { inspected: rows.length, findings };
};

module.exports.checkAlias = checkAlias;
