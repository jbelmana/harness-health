# harness-health

A deterministic, $0 sentinel that answers one question: **is the harness still what we think it
is?** It sweeps `~/.claude`, the wired hook/skill/rule surfaces, the scheduled-job fleet and every
active repo, reports what it finds, and applies nothing. (Its sibling, Upgrade Radar, answers what
the harness should *become*.)

Every check obeys the **no-silent-checks contract**: it reports items-inspected, and `items == 0` is
a FAIL, never a PASS. Four real "checker lied green" incidents on this box are why.

## The two legs, and why there are two

| Leg | Trigger | Roster |
|---|---|---|
| `launchd` | `com.jason.harness-health`, daily, catches up after sleep | `harness-git` `manifest` `hooks` `runtime` `residue` `fleet` |
| `session` | SessionStart hook, 24h-debounced, detached | the launchd six **plus** `two-homes` `repos` `skills-lint` |
| `session` (weekly) | same hook, **7d**-debounced, detached | `closeout-truth` (Tier-2) — own stamp, own cadence |

The split is **TCC, not taste.** launchd has no grant for `~/Desktop`, and a TCC-protected `readdir`
under launchd does not fail — it *blocks forever* in `open(2)` while `launchctl` reports the job as
running. All three session-only checks walk the configured workspace roots (`skills-lint` transitively: most
entries in `~/.claude/skills` are symlinks into pack repositories that live under those roots). `bin/sentinel.sh` bounds the
hazard at exit 124; the roster keeps it from arising.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | swept, no reds |
| 2 | swept, reds present — the box is unhealthy |
| 3 | **the report reached no human** (notifier skipped or failed). Outranks 2: reds are on disk either way, but a silent notifier is indistinguishable from a healthy box |
| 78 | `EX_CONFIG` — the config or a `--promote` refusal is wrong, not the box |
| 124 | watchdog kill (`bin/sentinel.sh`) — a check wedged |

## Runbook

**Configure the roster first.** `cp config.example.json config.json`, then replace every roster in
it with your own: `repos`, `mirrorPairs`, `heartbeats`, `aliases`, `ownedLaunchdPrefixes`,
`registryPaths`. `config.json` is **gitignored** — it describes one machine and never belongs in a
commit; `config.example.json` is the committed shape and the only thing a fresh clone has.

The loader resolves them in that order (`lib/config.js`): `HH_CONFIG` if set, else `config.json` if
present, else `config.example.json`. A run that falls through to the example says so on stderr in
three lines, because a sweep of a fictional roster reports *missing* for everything and reads exactly
like a broken box. `tests/acceptance.js` refuses to run at all without a `config.json`.

**Then provision the webhook.** `cp .env.example .env`, paste `HH_WEBHOOK_URL`, `chmod 600 .env`.
Until that lands, **exit 3 and a fleet self-red for `com.jason.harness-health` are EXPECTED** — the
sentinel is correctly reporting that nobody is being told. Both clear on the first run after the
webhook exists.

**Reports** are written to `state/pending-mirror/<local-date>-<leg>.md`. The SessionStart hook
copies them into `<HH_MIRROR_ROOT>/docs/harness-health/`, commits, and only then unlinks the original — so
a failed mirror retries next session instead of orphaning a report.

**Baseline promotion.** `bin/run-checks.js --promote` writes the FIM baseline and exits *without*
sweeping. That is deliberate: a run that both promoted and reported would be a detector refreshing
its own reference and then grading itself against it. Promote only when you have reviewed the drift
and decided it is intended; `--force` is required to replace an existing baseline.

**Dead-man.** The SessionStart hook checks heartbeat age before anything else and prints
`HARNESS-HEALTH DEAD-MAN` to stderr past 48h — it fires even when the run itself is debounced, which
is true for all but one hour in twenty-four. `heartbeat.json` is shared by both legs, so v1 semantics are
"either leg's run proves the sentinel lives". Per-leg freshness is Tier-1.1. Covered by
`tests/dead-man.test.js`, which drives the *installed* hook against a throwaway root.

## Tests

```
npm test                      # unit suite (node --test), no live sweep
node tests/acceptance.js      # the real sweep, graded against the ground-truth fixture
```

`tests/acceptance.js` is deliberately outside the `npm test` glob: it mutates the live registry and
its verdict is a scorecard a human reads. It grades against
`fixtures/ground-truth-example.md` — the rot YOUR box was measured to be carrying before any of
this existed. The shipped file is a synthetic example of that shape; replace its table with your own
measurements before the scorecard means anything, and note that the acceptance run refuses to start
without a `config.json`. Rows are `OPEN` (must be rediscovered now), `RESOLVED` (fixed — must *not* be
flagged), `TIER2` (out of Tier-1 scope by design) and `KNOWN-GAP` (real, and watched by nothing in
v1). **Never edit the fixture to make the scorecard pass**: fix the check, or prove the item gone
and record the evidence in the row.

## Tier-2: closeout-truth

`node tier2/closeout-truth.js [--days 45] [--limit 30] [--no-net] [--stdout]` — audits the fleet's
own completion claims. It samples the newest Stop-hook-enforced `Summary: / - Done:` trailers
across every project's transcripts, mines the checkable assertions (PR merged → `gh pr view`,
commit pushed → `git branch -r --contains`), and scores a **truth rate** = TRUE / (TRUE + FALSE +
SUSPECT). FALSE (ground truth contradicts the claim) is red; SUSPECT (commit exists locally, on no
remote ref) is yellow; UNVERIFIABLE (suites, deploys, unknown repos) is reported beside the rate,
never inside it. **BLIND** is the fifth verdict and the only one that indicts the
tool rather than a close-out: the repo is there but this process may not read it, so the verdict
says nothing about the claim. Red, excluded from the rate, and aggregated into one finding — the
operator action is a single grant, not N of them. A run where NOTHING graded is also red, whatever
the cause; a full table over a collapsed denominator is the shape a vacuous pass takes here.

Tier-2 because it breaks the Tier-1 charter twice — network (gh) and a whole-tree transcript sweep —
but it honors the same no-silent-checks contract (`lib/contract.js`: zero close-outs = FAIL) and
writes its report into `state/pending-mirror/`, so the SessionStart mirror carries it into
`<HH_MIRROR_ROOT>/docs/harness-health/` like any other leg. Run it manually or on demand; it is not on
either Tier-1 roster. Origin: profiling caught a close-out claiming a push that never happened. The
first baseline run scored a truth rate well short of 100%, with every SUSPECT turning out to be an
unpushed local commit — the defect class the run-sheet in `tier2/unpushed-runsheet.js` exists to
work through. Extraction is covered by `tests/closeout-extract.test.js`; the verdict
taxonomy and the vacuous-pass guard by `tests/closeout-blind.test.js`.

**It runs on the session leg, not launchd.** `bin/closeout-truth-weekly.sh` is
now spawned detached by the SessionStart hook on its own 7-day stamp
(`state/last-closeout-run`), independent of the sentinel's 24h stamp. The launchd job
`com.example.closeout-truth` is booted out and its plist renamed `.disabled`.

Why: launchd ran it as `/opt/homebrew/bin/node`, which holds no Full Disk Access grant, so every
repo under a protected root read as absent — one run filed every claim blind and exited 0 PASS.
The alternative was granting FDA to that binary, but it is a hand-linked mise symlink: a node
upgrade moves the target and silently voids the grant, and the grant would cover every hook on the
box. A session inherits the operator's own TCC context and needs no grant. Same reasoning as the three
session-only Tier-1 checks above — TCC, not taste.

## Where the design lives

The design notes, task briefs and sibling specs live with the operator, outside this repo. What is
load-bearing is in the code: every check carries a WHY block naming the incident it answers.

## License

MIT — see [LICENSE](LICENSE).

### Linux local-only session report

`node bin/run-checks.js --local-only` is an explicitly **PARTIAL**, local report.
It requires absolute `HH_CONFIG` and `HH_STATE` paths. It never falls back to the
shipped example and rejects other action flags, including `--promote`.

The private JSON roster must declare `mode: "linux-local-only"`, a nonempty
`interpreterPaths` array of absolute paths, a nonempty `files` array of
`{path: absolutePath, kind: "json" | "file"}`, and a nonempty `units` array of
`{scope: "user" | "system", name: unitName}`. Unit names must end in `.service`
or `.timer`. Use actual inventoried paths/units; no roster is inferred.

Only path/file reads and bounded `/usr/bin/systemctl show` queries run. There is
no hook execution, inference, network request, notification, weekly closeout,
manifest promotion, registry reconciliation, repository operation or report
mirror. The only writes are `local-only.json` and `local-only.md` evidence under
`HH_STATE`. JSON files receive bounded object-format validation; other files are
checked for readability only. Inactive services are availability warnings, not
automatic repair requests. The report always labels its scope PARTIAL, even
when every selected check passes, and lists unsupported surfaces.

For the installed SessionStart hook, explicitly set `HH_LOCAL_ONLY=1`,
`HH_HOOK_ROOT` to this reviewed source installation, and the same `HH_CONFIG` /
`HH_STATE`. This returns before the full sentinel, mirror and weekly stages.
An invalid local-only switch refuses full-mode fallback. A seven-second hook
budget bounds the report; a missing runner/config or failed evidence write
produces a visible unavailable message. Full mode and its existing macOS
behavior are unchanged when the switch is absent.
