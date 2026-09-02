'use strict';
// The live-vs-pack mirror rule, as its own CHECK NAME. The comparison itself still lives in
// checks/manifest.js (twoHomes/homeState are one algorithm with buildManifest, and splitting the
// code would have duplicated the directory-hash rule); what is split here is the ROSTER IDENTITY.
//
// WHY A SEPARATE NAME AND NOT A FLAG ON manifest (measured under launchd):
//
// Under launchd, readdir() on a TCC-protected directory does not fail — it BLOCKS FOREVER in
// open(2). No EPERM, no consent dialog the job can answer, and lstat() succeeds, so homeState()
// never reaches its `return null` (red) or UNREADABLE (yellow) branch. Every `mirrorPairs.truth`
// pointed into ~/Desktop/projects/skill-packs, so the daily 09:03 run wedged inside the pair walk,
// held the lock, and wrote neither report nor heartbeat while launchctl showed a live PID. (T12 adds
// one launchd-readable pair, harness-health-check.js under ~/src — but 8 of 9 still land in
// ~/Desktop, so ONE wedging pair is enough and this check stays session-only.)
//
// A `--no-pairs` flag on `manifest` would have fixed the wedge and opened a worse hole. T10's
// registry scoping resolves by CHECK NAME with inspected > 0, and manifest's inspected is dominated
// by the ~/.claude drift walk — so a pairless `manifest` still counts as "manifest looked", and
// every open pair finding would be CLEARED every morning and re-announced by the next session run.
// That is exactly the cross-leg false-clear storm lib/registry.js §SCOPE exists to prevent.
// With its own name, `two-homes` is simply absent from the launchd roster and its findings are
// untouchable there. The leg roster is bin/run-checks.js §LEGS.
const { twoHomes } = require('./manifest.js');

// Synchronous by contract (lib/contract.js reads out.inspected directly).
// An EMPTY mirrorPairs list is inspected 0 — a vacuous pass, which contract.js turns into a red.
// Deliberate: the pairs are the entire content of this check, so "nothing to compare" is a config
// defect to fix or a check to remove from the roster, never a green run.
function check(config) {
  return twoHomes((config || {}).mirrorPairs || []);
}

module.exports = check;
module.exports.check = check;
