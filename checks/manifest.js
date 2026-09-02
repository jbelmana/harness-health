'use strict';
// Gitignored-surface manifest (FIM) — and the ALGORITHM behind the two-homes rule, whose check
// identity now lives in checks/two-homes.js. check() here is drift only; twoHomes() below is
// exported for that module and for tests/manifest-two-homes.test.js, called by nothing in check().
//
// FIM discipline (design spec §disciplines #4): the scheduled run NEVER refreshes
// its own baseline. `check()` only ever READS `manifest.sha256`; the sole writer is
// `promote(dirs, outPath)`, which is operator-only and wired behind an explicit
// `--promote` flag by the orchestrator (T10). A detector that can promote its own
// baseline launders drift into "normal" and is worth nothing.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const SKIP = new Set(['node_modules', '.git']);
// Fixed sentinel, deliberately NOT an errno string: an errno would vary run to run
// (EACCES vs ENOENT vs EISDIR) and manufacture phantom drift on every comparison.
const UNREADABLE = 'UNREADABLE';
const MAX_FINDINGS = 40;
const DEFAULT_BASELINE = path.join(__dirname, '..', 'manifest.sha256');
// Editor/Finder debris that no human authored — excluded from two-homes comparison only,
// never from the manifest walk (the manifest's job is to report the surface as it is).
const JUNK = /(^|\/)\.DS_Store$|\.swp$|~$/;
const SHRINK_FLOOR = 0.5;
// WHOLESALE DELETION (ballot-locked escalation). Per-file drift is yellow because a
// changed or missing file is usually a human editing a human's file. More than half a surface
// vanishing at once is a different EVENT — an `rm -rf` on the wrong path, a half-finished restore,
// a sync client that resolved a conflict by deleting — and it never reads as normal maintenance.
// WHOLESALE_MIN keeps a 1-of-1 or 2-of-3 surface out of it: on a tiny surface "more than half" is
// one ordinary deletion, and a red the operator has to explain away is a red the operator mutes.
const WHOLESALE_FLOOR = 0.5;
const WHOLESALE_MIN = 4;

// A refused promotion is a normal, expected outcome, not an exceptional crash —
// it gets its own type so the CLI can catch it and print without a stack trace.
class PromoteRefused extends Error {
  constructor(message) { super(message); this.name = 'PromoteRefused'; }
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function hashFile(p) { try { return sha256(fs.readFileSync(p)); } catch { return UNREADABLE; } }
function mtimeOf(p) { try { return fs.lstatSync(p).mtimeMs; } catch { return 0; } }

// Recursive walk. Symlinks are recorded by target and never followed: a large share of the
// ~/.claude/skills entries point into pack repos, whose content has its own home.
// Entries are sorted so a re-promoted baseline diffs readably for a human reviewer.
function walk(dir, prefix, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { out[prefix] = UNREADABLE; return out; }
  for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (SKIP.has(ent.name)) continue;
    const key = `${prefix}/${ent.name}`;
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      let target; try { target = fs.readlinkSync(full); } catch { target = UNREADABLE; }
      out[key] = `SYMLINK→${target}`;
    } else if (ent.isDirectory()) walk(full, key, out);
    else if (ent.isFile()) out[key] = hashFile(full);
  }
  return out;
}

// A walk root is either a plain path (keyed by basename) or {dir, key}. check() and the
// --promote wiring both go through globEntries(), so the KEY IS THE GLOB STRING AS GIVEN
// — not basename(dir). Basename keying broke two ways: glob "skills/foo" produced key
// "foo/…", and drift() reconstructs finding paths as join(root, key), yielding a path
// that does not exist on disk; and two globs sharing a basename ("a/skills", "b/skills")
// collided into one namespace.
function toEntry(d) {
  if (typeof d === 'string') return { dir: d, key: path.basename(d) };
  return { dir: d.dir, key: d.key || path.basename(d.dir) };
}

// The single source of truth for glob→key derivation, shared by check() and promote()
// so a baseline can never be keyed differently from the run that verifies it.
function globEntries(config) {
  const cfg = config || {};
  const root = cfg.manifestRoot || path.join(os.homedir(), '.claude');
  return { root, entries: (cfg.manifestGlobs || []).map(g => ({ dir: path.join(root, g), key: g })) };
}

// buildManifest(roots) -> { "<key>/<relpath>": sha256 | "SYMLINK→target" }
function buildManifest(dirs) {
  const out = {};
  for (const d of dirs || []) { const e = toEntry(d); walk(e.dir, e.key, out); }
  return out;
}

function compare(base, now) {
  const b = base || {}; const n = now || {};
  return {
    added: Object.keys(n).filter(k => !(k in b)),
    removed: Object.keys(b).filter(k => !(k in n)),
    changed: Object.keys(n).filter(k => k in b && b[k] !== n[k]),
  };
}

// A "home" is a file OR a whole directory — the live-vs-pack pairs this rule exists
// for (pulse, rec) are skill directories. Directory hash is the hash of its own
// manifest with the root segment stripped, so two differently-named homes compare;
// directory mtime is its newest member.
function homeState(p) {
  let st; try { st = fs.lstatSync(p); } catch { return null; }
  if (!st.isDirectory()) return { hash: hashFile(p), mtime: st.mtimeMs };
  const root = path.basename(p);
  const m = buildManifest([p]);
  // Junk is excluded from BOTH the hash and the mtime max. A single Finder-dropped
  // .DS_Store in the copy otherwise changes its hash and makes it the newest member —
  // reported as RED "forward-sync would destroy it" over a file nobody authored.
  // The dir's own mtime is likewise not seeded in, because creating junk bumps it too.
  const all = Object.keys(m);
  const keys = all.filter(k => !JUNK.test(k)).sort();
  // An unreadable dir (or member) degrades to UNREADABLE rather than hashing a partial
  // tree — a partial hash would differ from its twin, fall through to the mtime branch,
  // and cry RED over what is only a permissions error.
  //
  // Tested on the UNFILTERED map, not on `keys`. The junk filter exists to keep .DS_Store out of
  // the HASH; running the unreadable guard after it meant an unreadable entry whose NAME happens to
  // match JUNK — a chmod-000 directory called `notes~`, a `.swp` left by a crashed vim — was
  // filtered away before the guard could see it, and the partial hash sailed on to the mtime branch
  // and reported RED "forward-sync would destroy it" over a permissions error. `m[root]` is an
  // element of `all`, so this one test subsumes the old two.
  if (all.some(k => m[k] === UNREADABLE)) return { hash: UNREADABLE, mtime: st.mtimeMs };
  const h = crypto.createHash('sha256');
  let newest = 0;
  for (const k of keys) {
    const rel = k.slice(root.length + 1);
    h.update(`${rel}|${m[k]}\n`);
    const t = mtimeOf(path.join(p, rel));
    if (t > newest) newest = t;
  }
  return { hash: h.digest('hex'), mtime: newest || st.mtimeMs };
}

// twoHomes(pairs) -> { inspected, findings }. CONSUMER: checks/two-homes.js (session leg only —
// every declared truth lives under ~/Desktop, which a launchd job cannot read).
// hash equal            => ok
// differ, copy newer    => RED  (forward-sync from truth would destroy live work)
// differ, truth newer   => yellow (copy is merely stale)
// differ, mtimes EQUAL  => yellow, deliberately. `c.mtime > t.mtime` is a strict comparison, so a
//   tie falls to the stale branch. A tie is what a scripted copy produces (cp -p, rsync -t, a
//   restore), which is the case where the copy is a REPRODUCTION and forward-syncing destroys
//   nothing. Calling a tie red would put a permanent red on every mirror installed by a tool.
function twoHomes(pairs) {
  const findings = [];
  let inspected = 0;
  for (const pair of pairs || []) {
    inspected++;
    const truth = pair && pair.truth; const copy = pair && pair.copy;
    const t = truth ? homeState(truth) : null;
    const c = copy ? homeState(copy) : null;
    if (!t) {
      findings.push({ severity: 'red', path: String(truth), symptom: 'declared source of truth missing — the copy is now the only home' });
      continue;
    }
    if (!c) {
      findings.push({ severity: 'yellow', path: String(copy), symptom: 'mirror copy missing — pair declared but never installed' });
      continue;
    }
    if (t.hash === UNREADABLE || c.hash === UNREADABLE) {
      findings.push({ severity: 'yellow', path: copy, symptom: 'mirror pair unreadable — the two homes could not be compared' });
      continue;
    }
    if (t.hash === c.hash) continue;
    findings.push(c.mtime > t.mtime
      ? { severity: 'red', path: copy, symptom: 'copy newer than declared source of truth — forward-sync would destroy it' }
      : { severity: 'yellow', path: copy, symptom: 'copy stale vs truth' });
  }
  return { inspected, findings };
}

// Operator-only baseline writer. Never called by check(); T10 wires it to `--promote`.
// Deliberate, reviewed, committed — that is the whole point of the ceremony.
//
// Guarded because a zeroed baseline is the one failure this system cannot report on
// itself: `{}` marks every file "absent from baseline" — a wall of yellow that reads as
// drift in the SURFACE when the real fault is that the DETECTOR lost its reference.
function promote(dirs, outPath, opts) {
  const file = outPath || DEFAULT_BASELINE;
  const force = !!(opts && opts.force);
  const m = buildManifest(dirs);
  const keys = Object.keys(m);
  if (!keys.length) {
    throw new PromoteRefused('promote refused: manifest is empty — an empty baseline reports every file as drift and can never report itself missing. Check the dirs argument.');
  }
  if (keys.every(k => m[k] === UNREADABLE)) {
    // A misspelled glob yields exactly one UNREADABLE entry, which sails past a count check.
    throw new PromoteRefused(`promote refused: all ${keys.length} entries are UNREADABLE — the paths are wrong or unreadable, not empty: ${keys.slice(0, 3).join(', ')}`);
  }
  const prior = baselineSize(file);
  if (prior && keys.length < prior * SHRINK_FLOOR && !force) {
    throw new PromoteRefused(`promote refused: ${keys.length} entries would replace ${prior} (>${(1 - SHRINK_FLOOR) * 100}% shrink). If the surface really shrank, re-run with { force: true }.`);
  }
  fs.writeFileSync(file, JSON.stringify(m, null, 1) + '\n');
  // UNREADABLE entries are ALLOWED into a baseline (only an all-UNREADABLE promote is refused), and
  // that is the right call — refusing over one bad mode would make the ceremony unrunnable. But it
  // was SILENT, and a baked-in sentinel is the worst kind of quiet: the surface under it is
  // unverifiable forever, and the run that finally reads it reports "content changed" over a
  // permissions fix. Counted and returned so bin/run-checks.js can say so at promote time, which is
  // the one moment a human is standing there to act on it.
  return { file, entries: keys.length, replaced: prior, unreadable: keys.filter(k => m[k] === UNREADABLE).length };
}

function baselineSize(file) {
  try { const b = JSON.parse(fs.readFileSync(file, 'utf8')); return b && typeof b === 'object' ? Object.keys(b).length : 0; }
  catch { return 0; }
}

// A key belongs to the glob it was walked under: `<globKey>` itself (the UNREADABLE-root case) or
// anything beneath it. String prefix, never `split('/')[0]` — multi-segment globs ("skills/foo") are
// the shipped shape and first-segment bucketing silently merges every glob under one root.
function owns(key, glob) { return key === glob || key.startsWith(`${glob}/`); }

// The escalation, computed PER SURFACE and off the FULL removed set — reading it off the capped row
// list below would hide the very event the cap exists to survive. The count rides as a non-hashed
// extra: lib/registry.js keys identity on `path|symptom`, so a count in the symptom would mint a new
// id every time one more file went missing and re-announce one ongoing deletion as many defects.
function wholesale(base, removed, globs, now, root, findings) {
  for (const g of globs || []) {
    // An UNREADABLE entry anywhere in the surface means its children could not be listed, so they
    // are "removed" in the diff and present on disk in reality. Reporting a permissions error as a
    // deletion sends the operator to restore files nobody deleted — the wrong-fix class this repo
    // keeps naming. The per-file drift rows still report the unreadable entry itself.
    if (Object.keys(now).some(k => owns(k, g) && now[k] === UNREADABLE)) continue;
    const total = Object.keys(base).filter(k => owns(k, g)).length;
    const gone = removed.filter(k => owns(k, g)).length;
    if (total < WHOLESALE_MIN || gone <= total * WHOLESALE_FLOOR) continue;
    findings.push({
      severity: 'red',
      path: path.join(root, g),
      symptom: 'wholesale deletion — most of this manifest surface is gone from disk',
      removed: gone, baseline: total,
    });
  }
}

// Round-robin, not class-by-class. The cap is 40 and the classes used to be concatenated
// changed→added→removed, so 60 changed files starved `removed` out of the report entirely — the
// class that carries deletions, and now the evidence for the wholesale red above.
function interleave(lists) {
  const out = [];
  for (let i = 0; lists.some(l => i < l.length); i++) {
    for (const l of lists) if (i < l.length) out.push(l[i]);
  }
  return out;
}

function drift(baselineFile, now, root, findings, globs) {
  if (!fs.existsSync(baselineFile)) {
    findings.push({ severity: 'red', path: baselineFile, symptom: 'no baseline — run --promote once, deliberately' });
    return;
  }
  let base;
  try { base = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); } catch { base = null; }
  if (!base || typeof base !== 'object') {
    findings.push({ severity: 'red', path: baselineFile, symptom: 'baseline unreadable or unparseable — run --promote once, deliberately' });
    return;
  }
  const d = compare(base, now);
  // The red leads the list deliberately: it is the finding the operator must read first, and
  // lib/report.js renders findings in the order a check returns them.
  wholesale(base, d.removed, globs, now, root, findings);
  const rows = interleave([
    d.changed.map(k => [k, 'content changed vs committed baseline']),
    d.added.map(k => [k, 'present on disk but absent from committed baseline']),
    d.removed.map(k => [k, 'in committed baseline but gone from disk']),
  ]);
  for (const [k, symptom] of rows.slice(0, MAX_FINDINGS)) findings.push({ severity: 'yellow', path: path.join(root, k), symptom });
  if (rows.length > MAX_FINDINGS) {
    findings.push({ severity: 'yellow', path: baselineFile, symptom: `${rows.length} manifest drifts total (list truncated, not dropped)` });
  }
}

// Synchronous by contract: runCheck() reads out.inspected directly, so a Promise
// would read as inspected=0 and self-report a vacuous FAIL (lib/contract.js).
// DRIFT ONLY. The mirror-pair half moved to checks/two-homes.js (T11): its truths live
// under ~/Desktop, and a launchd job's readdir() there BLOCKS FOREVER rather than failing, which
// wedged the daily run inside this function. `manifest` walks ~/.claude only — verified readable
// under launchd — so it stays on BOTH legs, and twoHomes() is called by nothing here.
function check(config) {
  const cfg = config || {};
  const { root, entries } = globEntries(cfg);
  const baselineFile = cfg.baselineFile || DEFAULT_BASELINE;
  const findings = [];
  const now = buildManifest(entries);
  const inspected = Object.keys(now).length;
  // The glob KEYS, not the dirs: they are the namespace every manifest key is written under, which
  // is what makes "half of ONE surface" answerable at all (globEntries() is the single source of
  // truth for that derivation, shared with promote()).
  drift(baselineFile, now, root, findings, entries.map(e => e.key));
  return { inspected, findings };
}

module.exports = check;
module.exports.check = check;
module.exports.buildManifest = buildManifest;
module.exports.compare = compare;
module.exports.twoHomes = twoHomes;
module.exports.promote = promote;
module.exports.globEntries = globEntries;
module.exports.PromoteRefused = PromoteRefused;
module.exports.UNREADABLE = UNREADABLE;
