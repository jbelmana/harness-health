'use strict';
// Residue: the debris a hand-edited harness leaves behind, and the skill surface it silently
// drops on the floor. Three probes, one theme — files that LOOK installed but never load.
//
// Why `.staged` is red and `.bak` is only yellow: Claude Code loads `rules/*.md`. A file named
// `ultracode-by-default.md.staged` is a rule the operator believes is active and that the loader
// has never once read — the silently-never-loads class, indistinguishable from working from the
// outside. A `.bak` copy loads nothing and breaks nothing; a PILE of them is the smell of
// hand-edits that were never rotated, which is drift, not breakage.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// `.bak`, `.bak-merge`, `.bak-2030-01-01`, `.bak.1`, `.bak2` — every rotation suffix seen in the
// wild. Anchored on a boundary so `notes.bakery.md` is not residue.
const BAK = /\.bak(\d|[-_.]|$)/;
const STAGED = /\.staged$/;
// Two backups is a human keeping one spare. Three is a habit nobody is cleaning up.
const BAK_FLOOR = 3;
const BAK_NAMED = 5;
const MAX_FINDINGS = 40;
// MEMORY.md has a 200-line ceiling; 170 is the "start pruning" line. Deliberately never red:
// red is a whole-check FAIL by contract (lib/contract.js), and a long index is a tidy-up, not a
// broken harness. Reds here would train the operator to ignore the notifier.
const MEMORY_CEILING = 200;
const MEMORY_WARN = 170;
// Claude Code names a project's memory directory after that project's ABSOLUTE PATH with every
// separator turned into a dash. Derived at runtime from a configured directory rather than written
// out as a literal, so no committed string carries an operator's username; `memoryProjectDir` in
// config.json supplies the path this box actually uses. Absent that key the default resolves under
// the home directory, which will not exist — and scanMemory() reports that as an explicit yellow
// ("the line-ceiling probe is blind") rather than passing quietly, which is the right first-run
// answer for a fresh clone: configure it, or be told the probe is watching nothing.
function memorySlug(dir) { return String(dir).replace(/\//g, '-'); }
function defaultMemoryFile(root, projectDir) {
  return path.join(root, 'projects', memorySlug(projectDir), 'memory', 'MEMORY.md');
}

function readDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
}

// Scans one directory for backup/staged residue. Returns both classes to the caller rather than
// pushing findings itself: `.staged` is per-file (any single one is a rule that never loads) but
// the list still has to be capped ACROSS both roots, and `.bak` is aggregated across both too.
function scanResidue(dir, counter) {
  const entries = readDir(dir);
  if (!entries) return { entries: null, baks: [], staged: [] };
  const baks = []; const staged = [];
  for (const ent of entries) {
    counter.inspected++;
    const full = path.join(dir, ent.name);
    if (STAGED.test(ent.name)) {
      staged.push({
        severity: 'red',
        path: full,
        symptom: 'staged file never loads — the loader reads .md only, so this content has never once been read',
      });
    } else if (BAK.test(ent.name)) baks.push(full);
  }
  return { entries, baks, staged };
}

// One aggregate finding, not one per file: five backups of two files is ONE habit to fix, and
// five findings would be five notifier lines for it. The count rides in the symptom to match
// harness-git.js; names are capped but the total is always stated, so nothing is dropped silently.
function backupFinding(root, baks) {
  if (baks.length < BAK_FLOOR) return null;
  const named = baks.slice(0, BAK_NAMED).map(p => path.basename(p)).join(', ');
  const more = baks.length > BAK_NAMED ? `, +${baks.length - BAK_NAMED} more` : '';
  return {
    severity: 'yellow',
    path: root,
    symptom: `${baks.length} unrotated .bak copies — hand-edit residue nobody cleaned up (${named}${more})`,
  };
}

// Walks ~/.claude/skills entries. Two different defects live here:
//   symlink that no longer resolves => RED. A large share of the entries are symlinks into skill packs; a
//     moved or deleted pack leaves a dangling link and the skill is simply absent from every
//     session, with no error anywhere.
//   real directory with no SKILL.md => YELLOW. Either a half-installed skill or a pack CONTAINER
//     holding other skills. The two are indistinguishable from disk, so the operator declares the
//     containers in `skillDirAllowlist` and everything else is a genuine gap.
// A symlink that resolves is healthy even if its target has no SKILL.md: the target's own home
// owns that content, and re-flagging it here would double-report every pack.
function scanSkills(dir, allowlist, findings, counter) {
  const entries = readDir(dir);
  if (!entries) {
    findings.push({
      severity: 'red',
      path: dir,
      symptom: 'skills directory unreadable — the entire skill surface is unverifiable, which reports as green',
    });
    return;
  }
  const raised = [];
  for (const ent of entries) {
    counter.inspected++;
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      // existsSync follows the link: false means the target is gone, not that the link is gone.
      if (!fs.existsSync(full)) {
        let target; try { target = fs.readlinkSync(full); } catch { target = 'unreadable'; }
        raised.push({
          severity: 'red',
          path: full,
          symptom: `skill symlink broken (→ ${target}) — this skill is silently absent from every session`,
        });
      }
    } else if (ent.isDirectory() && !allowlist.has(ent.name)) {
      if (!fs.existsSync(path.join(full, 'SKILL.md'))) {
        raised.push({
          severity: 'yellow',
          path: full,
          symptom: 'skill directory has no SKILL.md — never loads as a skill (declare it in skillDirAllowlist if it is a pack container)',
        });
      }
    }
  }
  findings.push(...raised.slice(0, MAX_FINDINGS));
  if (raised.length > MAX_FINDINGS) {
    findings.push({
      severity: 'yellow',
      path: dir,
      symptom: `${raised.length} skill-surface defects total (list truncated, not dropped)`,
    });
  }
}

// wc -l semantics: count newline-terminated lines, so the number matches what the operator sees.
function lineCount(text) {
  if (!text) return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

// A missing memory index is YELLOW, not silence: a mistyped path would otherwise make this probe
// report nothing forever, which is the silent-green failure this whole repo exists to catch.
function scanMemory(file, findings, counter) {
  counter.inspected++;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch {
    findings.push({
      severity: 'yellow',
      path: file,
      symptom: 'memory index missing at configured path — the line-ceiling probe is blind',
    });
    return;
  }
  const lines = lineCount(text);
  if (lines > MEMORY_WARN) {
    findings.push({
      severity: 'yellow',
      path: file,
      symptom: `memory index at ${lines}/${MEMORY_CEILING} lines — prune before the ceiling forces a truncating rewrite`,
    });
  }
}

// Synchronous by contract: runCheck() reads out.inspected directly (lib/contract.js).
// Every root is config-overridable so the suite runs against throwaway trees — a check that can
// only be tested against the operator's real ~/.claude is a check nobody dares change.
function check(config) {
  const cfg = config || {};
  const root = cfg.residueRoot || path.join(os.homedir(), '.claude');
  const findings = [];
  const counter = { inspected: 0 };

  const top = scanResidue(root, counter);
  if (!top.entries) {
    findings.push({ severity: 'red', path: root, symptom: 'harness root unreadable — the residue scan is blind' });
  }
  // rules/ is scanned as a second root rather than recursively: residue matters where the loader
  // looks, and a `.staged` file buried in plugins/cache is somebody else's artifact.
  const rules = scanResidue(path.join(root, 'rules'), counter);
  // Capped like every other list in this repo, and the total is always stated: a mass-staging
  // accident must not bury the rest of the report, and must not vanish from it either.
  const staged = [...top.staged, ...rules.staged];
  findings.push(...staged.slice(0, MAX_FINDINGS));
  if (staged.length > MAX_FINDINGS) {
    findings.push({ severity: 'red', path: root, symptom: `${staged.length} staged files total (list truncated, not dropped)` });
  }
  const bak = backupFinding(root, [...top.baks, ...rules.baks]);
  if (bak) findings.push(bak);

  scanSkills(cfg.skillsRoot || path.join(root, 'skills'), new Set(cfg.skillDirAllowlist || []), findings, counter);
  // Derived from `root`, not from homedir directly: one override isolates the WHOLE check onto a
  // throwaway tree, so no test can silently start reading the operator's real memory index.
  scanMemory(cfg.memoryFile || defaultMemoryFile(root, cfg.memoryProjectDir || os.homedir()), findings, counter);
  return { inspected: counter.inspected, findings };
}

module.exports = check;
module.exports.check = check;
module.exports.scanSkills = scanSkills;
module.exports.lineCount = lineCount;
module.exports.memorySlug = memorySlug;
module.exports.defaultMemoryFile = defaultMemoryFile;
module.exports.BAK_FLOOR = BAK_FLOOR;
