'use strict';
// Skill descriptions are the routing surface: the model picks a skill from its description alone,
// and never sees the body until after it has chosen. Two ways that surface fails silently —
//   too thin  — under ~48 chars there is nothing to disambiguate on, so the skill is either never
//               chosen or chosen for the wrong task, and both look like "the model ignored it".
//   too fat   — the listing budget is ~1536 chars per entry; past ~1200 the tail is one edit away
//               from being truncated away, taking the trigger phrases with it.
// Thresholds stolen from `skillspec` (spec decision 10: steal the taxonomy, adopt neither tool).
// The two class names lead the symptom string because the acceptance fixture (Task 13) matches
// findings by substring — renaming them silently breaks that scorecard.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SHORT = 48;
const BUDGET_WARN = 1200;
const BUDGET_CAP = 1536;
const MAX_FINDINGS = 40;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
// lintSkill's VERDICT, so check() can tell "linted" from "could not be read". Both count as
// inspected; only one of them is evidence about the MACHINE rather than about the skill.
// Two named sentinels rather than `true`/`'unreadable'`: a bare `true` on the success path reads as
// "counted", which is what invites the next reader to write `if (lintSkill(...)) inspected++` again
// — and that call site silently stops counting the moment a verdict is ever falsy.
const LINTED = 'linted';
const UNREADABLE = 'unreadable';

function readFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

// Deliberately NOT a YAML parser. Measured across every live SKILL.md on a working box: descriptions
// are quoted single-line scalars but for a handful of bare single-line ones, with ZERO block scalars
// (`|`, `>-`) and zero descriptions whose quote runs past the line. A dependency-free
// single-line read is therefore exact today, and the failure mode if that ever changes is the
// benign one: an unparsed description reads as empty and is flagged ambiguous — visible, not silent.
function field(frontmatter, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(frontmatter);
  if (!m) return null;
  const raw = m[1].trim();
  const q = raw[0];
  // Quotes are YAML syntax, not budget: counting them would report a 60-char description as 62 and
  // could push a borderline entry over a threshold on punctuation alone. Escapes are left as-is —
  // the longest live description is 757 chars against a 1200 threshold, so no escape-width
  // imprecision can change a verdict.
  if ((q === '"' || q === "'") && raw.length > 1 && raw[raw.length - 1] === q) return raw.slice(1, -1);
  return raw;
}

// Both classes are evaluated, not else-if'd: a 40-char description with a 1200-char `when_to_use`
// is genuinely both defects at once, and reporting only the first would hide a real one.
function lintSkill(file, raised) {
  const text = readFile(file);
  if (text === null) {
    // COUNTED as inspected even though it was never parsed: the file was probed, and the probe is
    // the inspected item (the unreadable-ROOT branch in check() has counted itself for exactly this
    // reason since T9). Not counting it meant a tree whose SKILL.md files are ALL unreadable —
    // a bad chmod -R, a half-restored backup — reported inspected:0, and lib/contract.js appended a
    // synthetic "inspected zero items" red ON TOP of N real yellows, burying the actionable cause
    // under boilerplate. Reported either way: a skill file the sentinel cannot read is exactly the
    // surface that would otherwise report green.
    raised.push({ severity: 'yellow', path: file, symptom: 'SKILL.md unreadable — its description cannot be linted, so this skill is unverifiable' });
    return UNREADABLE;
  }
  const m = FRONTMATTER.exec(text);
  const fm = m ? m[1] : '';
  const description = field(fm, 'description');
  const whenToUse = field(fm, 'when_to_use');
  const length = description ? description.length : 0;
  if (length < SHORT) {
    raised.push({
      severity: 'yellow',
      path: file,
      symptom: length === 0
        ? 'ambiguous_short_description: no description text in frontmatter — the model has nothing to route on'
        : `ambiguous_short_description: ${length} chars (<${SHORT}) — too thin for the model to route on: "${description}"`,
    });
  }
  // `when_to_use` is an optional second routing field; when present it shares the same per-entry
  // listing budget, so the budget test is on the SUM, not on the description alone.
  const combined = length + (whenToUse ? whenToUse.length : 0);
  if (combined >= BUDGET_WARN) {
    raised.push({
      severity: 'yellow',
      path: file,
      symptom: `description_listing_budget_risk: ${combined} chars of the ${BUDGET_CAP}-char listing budget — the tail truncates in the skills listing`,
    });
  }
  return LINTED;
}

// Synchronous by contract: runCheck() reads out.inspected directly (lib/contract.js).
// `skillsRoot` is overridable so the suite lints throwaway trees — a check that can only run
// against the operator's real ~/.claude/skills is a check nobody dares change (residue.js rule).
function check(config) {
  const cfg = config || {};
  const root = cfg.skillsRoot || path.join(os.homedir(), '.claude', 'skills');
  let entries;
  try { entries = fs.readdirSync(root); } catch {
    // inspected: 1 — the root itself was probed. Returning 0 would make lib/contract.js append a
    // SECOND, synthetic red ("inspected zero items") on top of this one, reporting two defects for
    // one and burying the actionable symptom under boilerplate (repos.js:197-219 idiom).
    return {
      inspected: 1,
      findings: [{ severity: 'red', path: root, symptom: 'skills root unreadable — the entire description surface is unverifiable, which reports as green' }],
    };
  }
  const raised = [];
  let inspected = 0;
  let unreadable = 0;
  for (const name of entries.sort()) {
    const dir = path.join(root, name);
    let stat;
    // statSync FOLLOWS symlinks — a large share of the entries here are links into skill packs, and a
    // link-blind walk would skip more than half the surface. A dangling link throws and is skipped
    // silently on purpose: residue.js already reports it as red, and two checks reporting one
    // defect trains the operator to read every finding twice.
    try { stat = fs.statSync(dir); } catch { continue; }
    if (!stat.isDirectory()) continue;
    const file = path.join(dir, 'SKILL.md');
    // A directory with no SKILL.md is a pack container or a half-install — residue.js's finding,
    // not this one. Not inspected either, so `inspected` stays honest about what was parsed.
    if (!fs.existsSync(file)) continue;
    if (lintSkill(file, raised) === UNREADABLE) unreadable++;
    inspected++;
  }
  // ALL-UNREADABLE ESCALATION. One unreadable SKILL.md is a yellow about that skill; EVERY skill
  // being unreadable is a single environmental fact about the machine — a `chmod -R` gone wrong, a
  // half-restored backup, a TCC denial — and it is not N defects, it is one. Reported as N yellows
  // it was also strictly worse than useless: a WARN (never a FAIL), capped at 40 so the true scale
  // was a footnote, and 40 rows of noise burying every OTHER check's findings in the notifier.
  //
  // Red, and it REPLACES the per-file rows rather than leading them: the operator cannot act on any
  // individual line here, and repeating one cause once per entry is how a report gets skimmed. The count
  // rides as a non-hashed extra so the id does not move as the number of skills does — the same
  // discipline as harness-git.js's `ghostCount` (lib/registry.js keys `path|symptom`).
  //
  // `inspected > 0` guards it: a tree with no SKILL.md at all is a vacuous run, and lib/contract.js
  // already owns that verdict.
  if (inspected > 0 && unreadable === inspected) {
    return {
      inspected,
      findings: [{
        severity: 'red',
        path: root,
        symptom: 'every SKILL.md is unreadable — the whole routing surface is unverifiable, which reports as green',
        unreadable,
      }],
    };
  }
  const findings = raised.slice(0, MAX_FINDINGS);
  // A pack-wide regression (one bad generator, 40 skills) must not bury every other check's
  // findings in the notifier, and must not vanish from the report either.
  if (raised.length > MAX_FINDINGS) {
    findings.push({ severity: 'yellow', path: root, symptom: `${raised.length} skill-description defects total (list truncated, not dropped)` });
  }
  return { inspected, findings };
}

module.exports = check;
module.exports.check = check;
module.exports.lintSkill = lintSkill;
module.exports.field = field;
module.exports.SHORT = SHORT;
module.exports.BUDGET_WARN = BUDGET_WARN;
module.exports.BUDGET_CAP = BUDGET_CAP;
