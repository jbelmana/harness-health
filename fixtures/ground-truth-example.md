# Ground truth — EXAMPLE acceptance baseline

**This file is a SHAPE, not a measurement.** Every row below is synthetic, written to show what a
real acceptance fixture looks like: the columns, the dispositions, the kinds of rot each check owns,
and the tone of an evidence note. Replace the whole table with what YOUR box was measured to be
carrying before the sentinel existed. A fixture inherited unchanged from someone else's repo grades
nothing — it is the shipped example of a baseline, in the same way `config.example.json` is the
shipped example of a roster.

`tests/acceptance.js` parses this table, runs the session leg for real, and grades the sweep against
it. It refuses to run at all without a `config.json`, because grading a fictional box produces a
scorecard about nothing.

**A detector never refreshes its own reference.** A row that stops rediscovering is either a bug in a
check or an item genuinely gone — and "genuinely gone" has to be PROVEN and written into the row as
evidence. Editing a row so the scorecard turns green is the one move this file exists to prevent.

**Maintenance log — example entry.** This is where a re-disposition is justified, in the operator's
own words, with the evidence attached: which rows moved, from what to what, and what was observed
that licensed the move. A maintenance log is what separates "proven gone, written down" from a quiet
refresh. Keep it append-only; a log that gets rewritten is not evidence either.

## How a row is graded

`expected-substring` is matched, case-insensitively, against `<path> — <symptom>` exactly as
`lib/report.js` renders it (paths shortened to `~`). `check` scopes the match to one check's
findings; `*` means "no finding from any check may match" and is used for rows no single Tier-1
probe owns.

| Disposition | Assertion | Counted in |
|---|---|---|
| `OPEN` | Tier-1 must find it in the run happening NOW | rediscovery % (numerator + denominator) |
| `RESOLVED` | fixed before or during the build — the sentinel must **not** flag it | false-positive count (target 0) |
| `TIER2` | semantic class deliberately outside Tier-1 (doc-vs-reality, count drift, contradiction, registry staleness) | neither — documented scope |
| `KNOWN-GAP` | catalogued, real, and watched by **nothing** in v1 — absence of a finding is not evidence of absence | neither — honest gap |
| `RECURRING` | rot that fluctuates with a live, actively-used box (unpushed commits, working-tree dirt) — present or absent by normal operation, so no single run can grade its presence; the check stays live and is still proven wired by the vacuous-check + check-count assertions | neither — documented, watched |

`KNOWN-GAP` is never promoted to `RESOLVED` on a quiet run. Nobody is watching, so quiet means
nothing; that is the whole point of the label.

| expected-substring | check | disposition | note |
|---|---|---|---|
| unpushed backup commits | harness-git | RECURRING | The harness repo auto-commits and nothing pushes, so this class RECURS BY DESIGN — present at ahead=6 on one run, quiet right after a push. Grading a single run on it is meaningless; harness-git stays live. |
| unrotated .bak copies | residue | OPEN | Catalogued at 4, still 4. `.bak` piles are the smell of hand-edits nobody cleaned up. |
| skills/example-orphan | residue | OPEN | Skill dir with no SKILL.md — never loads. Deliberately NOT in `skillDirAllowlist` (config §_skillDirAllowlist), so the yellow is the point. |
| example-stale-rule.md.staged | residue | RESOLVED | A `.md.staged` half-applied edit. Proven gone: the file left the scanned rules path and residue no longer finds it. Flips to OPEN if a `.md.staged` reappears under the active rules dir. |
| com.example.recheck | fleet | RESOLVED | Was exit 78 — the job could not read its own working tree under TCC. Proven fixed: relocated to a root launchd can read, job now exit 0. Flips to OPEN on any non-zero exit. |
| com.example.nightly-build | fleet | RESOLVED | Was exit 1. Now exit 0. Live-either-way like the `symlink` row: the underlying auth can lapse, so this flips to OPEN the moment it returns non-zero. |
| com.example.metrics.alpha | fleet | OPEN | Exit 1. |
| com.example.metrics.beta | fleet | OPEN | Exit 1. |
| com.example.metrics.gamma | fleet | OPEN | Exit 1. |
| com.jason.harness-health | fleet | RESOLVED | The sentinel's OWN self-red: exit 3 = EX_NOTIFY, no webhook. Proven fixed: webhook provisioned, job now exit 2 (reds found + notified), which `config.expectedExits` exempts — fleet correctly does not flag it. Flips to OPEN on an unexpected exit code. |
| ~/.claude/skills/example-skill-a | two-homes | RESOLVED | Was: live copy newer than the pack, because a pull never reached disk. Proven fixed: truth==copy, 0 differing files. Flips to OPEN on the next drift. |
| ~/.claude/skills/example-skill-b | two-homes | RESOLVED | Same class as `example-skill-a`: truth==copy, 0 diff. Flips to OPEN on drift. |
| ~/.claude/hooks/packs-sync-check.js | two-homes | RESOLVED | A file pair, not a directory pair (`copy stale vs truth`). Proven fixed: copy is byte-identical to truth. Flips to OPEN on drift. |
| ~/src/example-workspace — unpushed commits | repos | RECURRING | This repo's unpushed count fluctuates with every push (ahead=11 on one run, 0 the next). Same class as the harness-repo row; repos stays live. |
| ~/src/example-api — unpushed commits | repos | RECURRING | Has an upstream, and the ahead count fluctuates with pushes (was ahead=30, 0 later). Same unpushed class; repos stays live. |
| harness repo dirty | harness-git | RECURRING | The build committed the dirty paths once, but the harness repo goes dirty again whenever a session works in it. "Clean harness repo" is not a stable property of an actively-used box, so this cannot be a RESOLVED assertion. |
| rules/ | harness-git | RECURRING | `rules/` goes dirty whenever a session edits a rule. Same fluctuating class as `harness repo dirty`. The `dirtyExempt` guard it used to double as is preserved by the standalone `generated-example.md` row below. |
| generated-example.md | * | RESOLVED | Regenerated every session, permanently dirty, declared in `config.dirtyExempt`. Silenced, never uncounted — the run report lists the exemption every time. NO finding from ANY check may name it. |
| scripts/ | harness-git | RESOLVED | Content-level secret scan first, then the untracked scripts tracked in the harness repo. |
| pin | runtime | RESOLVED | A stale plugin pin in settings.json, repointed at the installed version. |
| symlink | runtime | RESOLVED | Interpreter chain: node/npm/npx resolve to the version manager. PASS today; flips to OPEN the moment a package-manager upgrade breaks the chain — the check is live either way. |
| example-legacy-mirror | * | RESOLVED | A drifted second copy of a script directory, retired in favour of one canonical home. |
| packs-sync-check | hooks | RESOLVED | The regression canary. The hooks check resolves, loads and (for allowlisted entries) EXECUTES the wired hooks; no finding here means the fix that was once stranded on a branch is live and running. |
| example-weekly-job.log | fleet | RESOLVED | A low-frequency job's liveness is watched as a log-freshness heartbeat (`config.heartbeats`, 192h) rather than by exit code, because it fires too rarely for an exit code to mean much. Fresh on the last run. |
| memory index at | residue | RESOLVED | Memory-index budget headroom — under the 170-line warn against a 200 ceiling. |
| hygiene | * | RESOLVED | A tool that measured the wrong repo. Fixed upstream. No Tier-1 check owns this surface; verified out-of-band, recorded here so the row is not silently dropped. |
| example-docs/patches/ | * | TIER2 | Dangling doc reference. Doc-vs-reality is the weekly Tier-2 pass, not a Tier-1 probe. |
| example-dead-script | * | TIER2 | A doc names a script and a ritual that no longer exist. |
| example-stale-registry-row | * | TIER2 | A stale "Active" row in the project registry — registry staleness is a Tier-2 lane. |
| skill count | * | TIER2 | Four disagreeing skill counts across docs — doc-count drift. |
| auth expiry | * | TIER2 | Tier-2's own auth exposure; mitigated at setup, watched by the AUTH exit code, not by a Tier-1 probe. |
| orphan skills | * | KNOWN-GAP | Skills with no backing pack home. Nothing in v1 asserts "every live skill has a backing pack". Quiet is not clean. |
| example-svc worktrees | * | KNOWN-GAP | Worktree registrations reconcile against the repos in `config.repos` only. A nested repo that is NOT a config row is never pointed at, so the condition can look gone while nobody is watching. The fix belongs in a config commit, not in the commit that authors this fixture. |
| example-tool no-upstream | * | KNOWN-GAP | `expectUpstream:false` in config, with the cost written into the row: `repos.js` returns early on that branch, so that repo's unpushed count is UNMEASURED until `git push -u origin main`. A declared blind spot is still a blind spot. |
| example-tripwire.sh | * | KNOWN-GAP | Hook/rule file twins that are not in `mirrorPairs` drift unwatched. `tests/mirror-coverage.test.js` enumerates pack DIRECTORY twins only, so a standalone file pair is invisible to the coverage guard. |
| agent-behavioral | * | KNOWN-GAP | Fabricated citations, authorization escalation. A named honest gap: no static check catches these, and no LLM lane is claimed to either. |
