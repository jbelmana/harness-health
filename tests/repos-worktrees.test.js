const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const check = require('../checks/repos.js');
const { git, tmp, real, soloRepo, stale } = require('./helpers/git-repos.js');

// The worktree half of the repos sweep: registry-vs-disk, and the ownership test that decides what
// "on disk" even means. Split from repos.test.js by responsibility, not by size.

test('worktrees: registered-matches-disk is silent, each mismatch direction is yellow', () => {
  const repo = soloRepo();
  git(repo, 'worktree', 'add', '.wt-feature', '-b', 'feature');
  assert.deepEqual(stale(check({ repos: [{ path: repo }] }).findings), []);

  fs.rmSync(path.join(repo, '.wt-feature'), { recursive: true }); // registered, gone from disk
  const pruned = stale(check({ repos: [{ path: repo }] }).findings);
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].severity, 'yellow');
  // The two counts are NON-HASHED fields. A worktree tree that grows by one while the mismatch
  // stays unfixed is the same defect, and a count in the hashed symptom would mint a second
  // registry id for it (harness-git.js `ahead`, repos `count`, runtime `pinCount` — same class).
  assert.equal(pruned[0].registered, 1);
  assert.equal(pruned[0].disk, 0);
  assert.ok(!/\d/.test(pruned[0].symptom), `counts leaked into the hashed text: ${pruned[0].symptom}`);

  // The other direction has to be a GENUINE orphan — a checkout whose admin entry was deleted —
  // because an empty directory is (correctly) no longer counted as a worktree at all.
  git(repo, 'worktree', 'prune');
  git(repo, 'worktree', 'add', '.worktrees/orphan', '-b', 'orphan');
  fs.rmSync(path.join(repo, '.git/worktrees/orphan'), { recursive: true }); // admin gone, checkout stays
  fs.writeFileSync(path.join(repo, '.worktrees/.DS_Store'), 'junk');        // must not inflate M
  const orphan = stale(check({ repos: [{ path: repo }] }).findings);
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0].registered, 0);
  assert.equal(orphan[0].disk, 1);
});

test('the LAST pruned entry taking .git/worktrees with it does not blind the orphan direction', () => {
  const repo = soloRepo();
  git(repo, 'worktree', 'add', '.wt-solo', '-b', 'solo');
  fs.rmSync(path.join(repo, '.git/worktrees'), { recursive: true }); // admin dir itself is gone now
  // realpath of a non-existent path returns its INPUT unresolved, so a root joined after the
  // realpath would stay logical (/var/…) while git wrote gitdir: physically (/private/var/…).
  const orphan = stale(check({ repos: [{ path: repo }] }).findings);
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0].registered, 0);
  assert.equal(orphan[0].disk, 1);
});

test('a .wt- dir owned by ANOTHER repo is not counted; only this repo\'s own checkouts are', () => {
  const repo = soloRepo();
  const other = soloRepo();
  // The example-app shape: sibling/nested repos parking their worktrees inside this repo's root. Counting
  // by name alone reported "0 registered vs 17 on disk" forever, with no action that could fix it.
  git(other, 'worktree', 'add', path.join(repo, '.wt-foreign'), '-b', 'foreign');
  fs.mkdirSync(path.join(repo, '.wt-scratch'));           // plain dir that merely looks like one
  fs.writeFileSync(path.join(repo, '.wt-scratch/n.txt'), 'x');
  assert.deepEqual(stale(check({ repos: [{ path: repo }] }).findings), []);
  assert.equal(check.onDiskWorktrees(repo, path.join(real(repo), '.git/worktrees')), 0);

  git(repo, 'worktree', 'add', '.wt-mine', '-b', 'mine');  // our own: registered AND on disk
  assert.deepEqual(stale(check({ repos: [{ path: repo }] }).findings), []);
  fs.rmSync(path.join(repo, '.wt-mine'), { recursive: true });
  const mismatch = stale(check({ repos: [{ path: repo }] }).findings)[0];
  assert.equal(mismatch.registered, 1);
  assert.equal(mismatch.disk, 0);
});

test('a worktree outside the .wt-*/.worktrees convention is not a phantom mismatch', () => {
  const repo = soloRepo();
  const outside = path.join(tmp('wt-elsewhere'), 'checkout');
  git(repo, 'worktree', 'add', outside, '-b', 'elsewhere');
  assert.deepEqual(stale(check({ repos: [{ path: repo }] }).findings), []);
});
