#!/usr/bin/env node
'use strict';
// Terminal local-only branch: never load the normal notifier, registry, hook
// smoke probes or remote closeout. Explicit scope and evidence remain PARTIAL.
if (process.argv.includes('--local-only')) {
  try { process.exitCode = require('../lib/local-only.js').run(process.argv.slice(2)); }
  catch { process.stdout.write('HARNESS-HEALTH UNAVAILABLE: local-only evidence could not be completed\n'); process.exitCode = 78; }
  return;
}
// The sentinel's entry point. Runs one LEG of checks, writes the daily report, diffs the finding
// registry, stamps a heartbeat, and says one line out loud — then exits with a code the caller can
// act on. Rendering lives in lib/report.js; this file decides what runs and what the run is worth.
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, resolveConfigFile, isExampleConfig } = require('../lib/config.js');
const { runCheck } = require('../lib/contract.js');
const registry = require('../lib/registry.js');
const report = require('../lib/report.js');
// require() of an .mjs works on node 24 because notify.mjs has no top-level await. Deliberately NOT
// solved by adding "type":"module" — every check and lib in this repo is CJS.
const { notify } = require('../lib/notify.mjs');

const ROOT = path.join(__dirname, '..');
// sysexits.h: 78 is EX_CONFIG, "something was wrong in the user's configuration". launchd surfaces
// the last exit status, so a distinct code is the difference between "the box is unhealthy" and
// "this JSON file is wrong" without opening a log.
const EXIT = { ok: 0, red: 2, notify: 3, config: 78 };

// `repos`, `two-homes` and `skills-lint` are SESSION-ONLY: all three read ~/Desktop, and a launchd
// job cannot. `skills-lint` reads it TRANSITIVELY, which is why it took a wedge to find — roughly
// half the entries in ~/.claude/skills are symlinks into pack repos, and checks/skills-lint.js
// follows them by design (a link-blind walk would skip more than half the surface). lstat, readlink
// and even stat all succeed on those links under launchd; the readFile of SKILL.md is what blocks.
// The surface only changes during sessions, which run daily anyway, so nothing is lost by the move —
// and the alternative (a `followSymlinks` config seam) buys marginal daily value for real surface.
//
// MEASURED, and it is worse than the "wall of confident reds" this comment used to
// predict: under launchd, readdir() on a TCC-protected directory does not fail, it BLOCKS FOREVER in
// open(2) — no EPERM, no answerable consent prompt, while lstat() succeeds. The first real kickstart
// wedged inside the mirror-pair walk, held the lock, and wrote neither report nor heartbeat while
// `launchctl print` said `state = running`. bin/sentinel.sh's watchdog now bounds that at exit 124.
//
// `two-homes` is a separate CHECK NAME rather than a flag on `manifest` because scoping below
// resolves by name with inspected > 0: a pairless `manifest` would still count as "manifest looked"
// and would clear every open pair finding every morning. See checks/two-homes.js §WHY.
const LAUNCHD_LEG = ['harness-git', 'manifest', 'hooks', 'runtime', 'residue', 'fleet', 'aliases'];
// `registry-paths` joins the session-only readers for the same reason: it parses the workspace
// CLAUDE.md and readdir()s ~/Desktop/projects, both of which wedge a launchd job under TCC.
const LEGS = { launchd: LAUNCHD_LEG, session: [...LAUNCHD_LEG, 'two-homes', 'repos', 'skills-lint', 'registry-paths'] };

function firstLine(e) { return String((e && e.message) || e).split('\n')[0]; }

// Operator-only, and TERMINAL: it writes the FIM baseline and exits without sweeping. A run that
// both promoted and reported would be a detector refreshing its own reference and then grading
// itself against it (checks/manifest.js §FIM discipline).
function promote(config, force) {
  const manifest = require('../checks/manifest.js');
  try {
    // `config.baselineFile` deliberately, not a bare undefined: check() READS that key, so promoting
    // to manifest.js's built-in default while the check reads somewhere else would write a baseline
    // nothing verifies against and leave the check reporting "no baseline" forever. Undefined when
    // the key is absent — which is the shipped config — so the default path is unchanged.
    const r = manifest.promote(manifest.globEntries(config).entries, config.baselineFile, { force });
    process.stdout.write(`promoted ${r.entries} entries → ${r.file} (replaced ${r.replaced})\n`);
    // Said out loud, never fatal. A baseline may legitimately contain UNREADABLE entries, but every
    // one of them bakes a surface in as unverifiable — and the run that finally reads it reports
    // "content changed vs committed baseline" over what was only a permissions fix. This is the one
    // moment a human is standing at the terminal to decide whether that is what they meant.
    if (r.unreadable) {
      process.stderr.write(`promote: ${r.unreadable} of ${r.entries} entries baked in as UNREADABLE — those paths are unverifiable until re-promoted\n`);
    }
    return EXIT.ok;
  } catch (e) {
    // A refusal is a designed outcome, not a crash: printing a stack trace over it teaches the
    // operator to skim past the sentence that says exactly what to do.
    if (e instanceof manifest.PromoteRefused) { process.stderr.write(`${e.message}\n`); return EXIT.config; }
    throw e;
  }
}

async function main(argv) {
  const args = new Set(argv);
  const legArg = argv.find(a => a.startsWith('--leg='));
  const leg = legArg ? legArg.slice('--leg='.length) : 'launchd';
  // An UNKNOWN leg exits 78, but an OMITTED one used to under-check in silence: a caller that
  // dropped the flag would quietly stop sweeping the repos, and a sentinel that goes quiet about
  // unpushed work is the failure this repo exists to prevent. Said out loud, not made fatal —
  // `--promote` legitimately carries no leg.
  if (!legArg && !args.has('--promote')) {
    process.stderr.write('run-checks: no --leg= given, defaulting to launchd (repos will NOT run)\n');
  }
  const configFile = resolveConfigFile(ROOT, process.env.HH_CONFIG);
  let config;
  try { config = loadConfig(configFile); } catch (e) {
    process.stderr.write(`run-checks: unusable config ${configFile} — ${firstLine(e)}\n`);
    return EXIT.config;
  }
  // SAY WHICH ROSTER WAS SWEPT — and be precise about what "example" does and does not mean, because
  // the report that follows is a MIX. The example's repos, mirror pairs, heartbeats and aliases are
  // fictional and resolve to "missing", which reads as a broken box rather than an unconfigured one.
  // But `harnessRepo: null` defaults to ~/.claude, so harness-git, manifest, hooks and residue sweep
  // THIS machine for real and their findings are true. A banner that said only "fictional" would
  // teach the reader to discard findings that are about their own box.
  if (isExampleConfig(configFile)) {
    process.stderr.write(`run-checks: NO config.json — using the SHIPPED EXAMPLE (${path.basename(configFile)}).\n`
      + '            Its repos/mirrors/heartbeats are fictional and report as missing; the checks that\n'
      + '            read ~/.claude (harness-git, manifest, hooks, residue) are about THIS machine.\n');
  }
  if (!LEGS[leg]) {
    process.stderr.write(`run-checks: unknown leg "${leg}" — expected one of ${Object.keys(LEGS).join(', ')}\n`);
    return EXIT.config;
  }

  // state/ is gitignored, so a fresh clone has neither directory. Created BEFORE any check runs:
  // discovering the ENOENT after a full sweep throws that sweep away (T2's failure).
  // HH_STATE keeps the suite off the operator's real registry, and gives T11/T12 a seam.
  const stateDir = process.env.HH_STATE || path.join(ROOT, 'state');
  const mirrorDir = path.join(stateDir, 'pending-mirror');
  fs.mkdirSync(mirrorDir, { recursive: true });

  if (args.has('--promote')) return promote(config, args.has('--force'));

  const results = LEGS[leg].map(name => runCheck(name, () => require(`../checks/${name}.js`)(config)));
  const t = report.tally(results);
  const now = new Date();
  const ts = now.toISOString();          // UTC in the machine-readable record…
  const date = report.localDate(now);    // …local for the file a human opens. See lib/report.js.
  // The check name rides along so a finding in the notifier says which probe raised it. It is NOT
  // part of identity — lib/registry.js hashes `path|symptom` only.
  const findings = results.flatMap(r => r.findings.map(f => ({ ...f, check: f.check || r.check })));
  // SCOPE is the checks that actually LOOKED — never the leg roster.
  //
  // Two ways a check ends up in the roster without having looked. (1) It is not on this leg at all:
  // launchd skips `repos`, `two-homes` and `skills-lint` (~/Desktop), and an unscoped diff cleared all 13 repos
  // findings every launchd run, re-announcing them on the next session run. (2) It CRASHED:
  // lib/contract.js contains the throw and returns a normal result, so the check is still in the
  // roster while its real findings are simply absent — measured, a harness-git crash emitted a false
  // `CLEARED ~/.claude — unpushed backup commits` and the recovery run re-announced it as NEW. Under
  // T11's schedule one transient git throw is enough to fire that pair.
  //
  // `inspected > 0` is the discriminator rather than sniffing findings for a `check crashed:`
  // symptom: it is the same measure lib/contract.js already refuses to call a pass, it needs no
  // string-matching against a symptom lib/registry.js separately parses (two parsers for one string
  // is how they drift apart), and it also covers the third way a check fails to look — a vacuous run
  // over an empty config section, where resolving is just as wrong.
  const looked = results.filter(r => r.inspected > 0).map(r => r.check);
  const { appeared, resolved } = registry.diff(
    path.join(stateDir, 'registry.jsonl'), findings, ts, { scope: looked });

  // ATOMIC, via a temp file OUTSIDE pending-mirror. T12's SessionStart hook copies whatever it
  // finds in that directory into the workspace repo and commits it, so a plain writeFileSync races
  // it: a mirror that reads the file mid-write commits a TRUNCATED report — a half-report is worse
  // than no report, because it looks like a finished one. The temp lives in stateDir (same
  // filesystem, so the rename is atomic) rather than in mirrorDir, where the hook would see it.
  const reportTmp = path.join(stateDir, `.report-${leg}.tmp`);
  fs.writeFileSync(reportTmp, report.renderReport({ leg, ts, results, config, appeared, resolved }));
  fs.renameSync(reportTmp, path.join(mirrorDir, `${date}-${leg}.md`));
  // Heartbeat BEFORE notify, always. A notifier outage must not cost the run its liveness record:
  // T12's dead-man switch reads this file to decide whether the sentinel itself is still alive, and
  // a missing heartbeat there means "nothing ran", which would be a lie.
  fs.writeFileSync(path.join(stateDir, 'heartbeat.json'),
    JSON.stringify({ ts, leg, red: t.red, yellow: t.yellow, inspected: t.inspected, ms: t.ms }, null, 1) + '\n');

  if (!args.has('--no-notify')) {
    const lines = report.notifyLines({ leg, date, red: t.red, yellow: t.yellow, inspected: t.inspected, appeared, resolved });
    const res = await notify(process.env.HH_WEBHOOK_URL || config.webhookUrl, lines.join('\n'));
    if (!res || !res.ok) {
      const why = res && res.skipped ? 'no webhook configured' : `status ${res && res.status}${res && res.error ? ` (${res.error})` : ''}`;
      process.stderr.write(`run-checks: notify failed — ${why}. The report was written; nobody was told.\n`);
      // OUTRANKS the red exit. A sweep whose result reached no human is worse than a known red:
      // the reds are on disk either way, but a silent notifier is indistinguishable from a healthy
      // box, which is the exact failure this whole system exists to make impossible.
      return EXIT.notify;
    }
  }
  return t.red > 0 ? EXIT.red : EXIT.ok;
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
  process.stderr.write(`run-checks: ${firstLine(e)}\n`);
  process.exitCode = 1;
});
