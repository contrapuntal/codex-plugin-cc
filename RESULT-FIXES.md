# codex-plugin-cc — "fails to return results" fix set (local patch)

**Status:** local, unpushed patch set applied on top of upstream `openai/codex-plugin-cc` v1.0.4.
**Created:** 2026-06-17 (updated 2026-06-18: added **#372** + made `/codex:rescue` default to background — see §10; updated 2026-06-19: GAP 1 retention guard, applied **#347** for verifiable delegation, a Codex self-review pass with follow-up fixes, and closed the F2 review-detach residual — see §11)
**Author of patch set:** local (community PRs cherry-picked from upstream, not maintainer-reviewed).
**Base:** `main` @ `807e03a` ("bump plugin version to 1.0.4 (#244)") — the last commit merged upstream (nothing has merged to `main` since 2026-04-18).
**Branch:** `apply-result-fixes` in worktree `/home/yangaar/proj/codex-plugin-cc-applyfixes`.
**Claude Code at time of work:** 2.1.179.

---

## 1. Why this exists

The plugin (`/codex:review`, `/codex:adversarial-review`, `/codex:rescue`, `/codex:status`,
`/codex:result`, `/codex:cancel`) delegates work to Codex and runs jobs in the background.
Users repeatedly hit **"the result never comes back"**: a job (often `--background`) ends up
stuck reporting *"still running"* forever, returns empty/stale output, hangs, or the session
won't end because the broker shutdown hangs.

Diagnosis traced this to a small number of concrete code-level defects (Section 2). Upstream
has a large backlog of fix PRs for them, but **none were merged** (repo merged nothing since
2026-04-18). This patch set applies five of those PRs locally so the shipped 1.0.4 actually
returns results.

---

## 2. Failure modes (root causes)

All verified against the stock 1.0.4 source. The unifying defect: **a job's status is only
ever written by the process that runs it** (`running` at start, `completed`/`failed` at end),
and **nothing else reconciles it** — no PID-liveness check, no watchdog, no timeout. So if that
process dies, is reaped, or hangs between the two writes, the job is frozen at `running`
permanently. Four distinct bugs all surface identically as *"still running" forever*.

| # | Failure mode | Where | User-visible symptom | Category |
|---|---|---|---|---|
| F1 | **SessionEnd deletes finished results.** `cleanupSessionJobs` filters out *every* job for the ending session — including `completed` ones — and `saveState` unlinks their files. | `scripts/session-lifecycle-hook.mjs` `cleanupSessionJobs()` (the `jobs.filter(job => job.sessionId !== sessionId)` removes completed jobs too; only `queued`/`running` get a process kill) | `/codex:result` → "No finished Codex jobs found"; result that existed seconds earlier is gone, esp. when fetched from a new session | state-file / lifecycle |
| F2 | **`review --background` has no real detach.** `handleReviewCommand` has no `if (options.background)` branch — it always calls `runForegroundCommand`. Unlike `handleTask`, there is no detached worker; backgrounding relies entirely on Claude obeying the command `.md`'s `Bash(run_in_background:true)`. | `scripts/codex-companion.mjs` `handleReviewCommand` (vs `handleTask` → `options.background` → `enqueueBackgroundTask` → `spawnDetachedTaskWorker`) | review backgrounded in a turn that ends → completion write never happens → stuck `running` | prompt-dependency / lifecycle race |
| F3 | **No liveness reconciliation → permanent zombie `running`.** Detached `task` workers run with `stdio:"ignore"` (errors invisible) and only write a terminal status at the very end. If SIGKILL'd / OOM'd / reaped (incl. by the SessionEnd hook), the job freezes at `running`. Nothing flips a dead PID to `failed`. | `scripts/lib/job-control.mjs` (a `status==="running"` job was treated active forever; no `process.kill(pid,0)` probe anywhere) + `spawnDetachedTaskWorker` `stdio:"ignore"` | `/codex:status` shows "running" forever; `/codex:result` → "is still running" indefinitely | lifecycle / missing liveness |
| F4 | **Broker / app-server lifecycle leak + shutdown hang.** No parent-death watcher in `app-server-broker.mjs` (brokers outlive their spawner — see `KNOWN_ISSUES.md`). `sendBrokerShutdown` had no timeout, so the SessionEnd hook could hang. A half-dead reused broker can pass the readiness ping then drop mid-turn → result written as a terse `failed` with no payload, or never written. | `scripts/lib/broker-lifecycle.mjs`, `scripts/app-server-broker.mjs` | session won't end / hangs at shutdown; or terse `failed` with no Codex output; orphaned broker+app-server processes accumulate | broker lifecycle / socket |
| F5 | **`/codex:rescue` returns a fabricated stub / empty output.** The rescue subagent could return a forwarder stub ("running in background…") or nothing instead of the real Codex result, because the agent prompt allowed answering without invoking the companion Bash call. | `agents/codex-rescue.md` (prompt contract) | rescue "succeeds" but the user gets a stub or empty reply, never the actual Codex output | prompt-contract |

(Inferred-completion races and strict-`JSON.parse` of structured review output are adjacent
contributors but were out of scope for this set.)

---

## 3. Patches applied (the five PRs) and why

Chosen as **one PR per failure mode with minimal mutual conflict**. The hot file is
`scripts/lib/codex.mjs` (`captureTurn`) — several candidate PRs rewrite it, so exactly one
(#184) was allowed to "own" it; everything else lives on disjoint files.

| Order | PR | Title | Fixes | Why this one | Files touched |
|---|---|---|---|---|---|
| 1 | **#300** | bound `sendBrokerShutdown` / SessionEnd hang | F4 (shutdown hang) | Smallest/tightest fix; bounds shutdown to a timeout and resolves on expiry so SessionEnd can't hang. Independent third-party repro. | `scripts/lib/broker-lifecycle.mjs` (`sendBrokerShutdown`) |
| 2 | **#343** | clean up stale brokers + lock state updates | F4 (stale brokers) + state-clobber races | Adds PID-identity validation before killing a broker (`isExpectedBrokerProcess`) and a cross-process state lock (`withStateLock`) so concurrent `/codex:*` runs don't corrupt `state.json`. Touches a *different* function in `broker-lifecycle.mjs` than #300. | `scripts/lib/broker-lifecycle.mjs` (`teardownBrokerSession`), `scripts/lib/state.mjs` |
| 3 | **#184** | captureTurn timeout + dead-PID reconcile | **F3 (primary)** + F2 mitigation + turn hangs | The broadest, freshest captureTurn PR. Adds `markDeadPidJobFailed` + `reconcileIfDead` called on **every status/result read** (a single status query surfaces a dead worker — no polling watcher needed), a wall-clock `runTrackedJob` timeout, and a broker exit-subscription. **Deliberately doubles as the liveness fix**, so #373 was *not* needed (avoids two competing reconcilers in the same files). | `scripts/lib/codex.mjs`, `scripts/lib/job-control.mjs`, `scripts/lib/tracked-jobs.mjs`, `scripts/lib/process.mjs`, `scripts/app-server-broker.mjs` |
| 4 | **#319** | rescue: require Bash invocation unconditionally | F5 | Minimal, surgical prompt-contract fix: the rescue agent MUST invoke the companion Bash call exactly once and may never fabricate a Codex reply. Zero source-file collision. | `agents/codex-rescue.md` |
| 5 | **#355** | keep background jobs alive across SessionEnd | F1 (partial) + F3 (don't kill live bg work) | Tags jobs `background:true`; SessionEnd cleanup **skips** them and **defers** broker shutdown, so a backgrounded job isn't deleted/killed before it can return. | `scripts/session-lifecycle-hook.mjs`, `scripts/codex-companion.mjs` |
| 6 | **#372** *(added 2026-06-18)* | run foreground task in a detached worker | **F6** (foreground task killed when the launching agent exits) | Routes the *foreground* task path through `enqueueDetachedTask` + an observer that polls the log. The Codex run lives in an OS-detached worker that survives the turn/subagent ending and Claude Code's 10-min Bash ceiling, so it can't die silently mid-run; result stays retrievable via `/codex:result`. Worker is also tagged `background:true`, so #355 protects it from SessionEnd. | `scripts/codex-companion.mjs`, `scripts/lib/job-control.mjs` |

### Why these and not the others
- **#373 / #361 dropped** — both compete with #184 for `captureTurn`; taking more than one forces resolving overlapping logic in the same files for no extra coverage. #184 is the most complete single owner.
- **#261, #243 dropped** — strict subsets of #184. (#243's "clean final-answer-then-disconnect = success" nuance is worth porting into #184 later.)
- **#225, #218, #297 dropped** — liveness fixes superseded by #184; #218 additionally treats `EPERM` as "dead" (can reap a *live* job).
- **#216, #293 dropped** — conflicting/`DIRTY` with `main` and effectively abandoned.
- **#249 dropped** — near-duplicate of #319 (edits the same lines).
- **#346 dropped** — adjacent but 16 files / no CI; too risky.

### Optional upgrades not taken (candidates for later)
- **#296** — the only PR in the backlog with **green CI + real tests** (repo CONTRIBUTOR). Fixes rescue more deeply (adds `task --stdin` to bypass shell-quoting corruption). Collides with #184 on `codex.mjs` and with #355 on `codex-companion.mjs`; would need conflict resolution. Consider swapping it in for / stacking it on #319.
- **#372 — APPLIED 2026-06-18** (see §10). The stderr-leak review note no longer applies: the current #372 head filters streamed progress via `isStreamableProgressLine()` (an allowlist in `job-control.mjs`) and renders the result body on stdout, instead of the old `startsWith("[")` heuristic.

---

## 4. Residual gap (NOT fixed by this set)

**F1 is only partially closed.** #355 spares only `background:true` jobs from SessionEnd
cleanup. An *un-tagged foreground* `completed` job is still purged on session end, and a
no-reference `/codex:result` in a *new* session still filters to the current `sessionId`
(so a prior session's result needs an explicit task-id). If full closure is wanted, add a
one-line guard in `cleanupSessionJobs` so the `saveState` filter never drops `completed`/
`failed` jobs (only kill/clear active ones). Not applied here — kept as a known follow-up.

---

## 5. How it was applied

- Created a git worktree off committed `main` (807e03a) so the user's checkout + its WIP stayed untouched:
  `git -C ~/proj/codex-plugin-cc worktree add -b apply-result-fixes <worktree> 807e03a`
- Fetched each PR head (`git fetch origin pull/<N>/head:pr-<N>`) and merged them `--no-ff` in the order above.
- **Only one conflict across all five:** #300 and #343 both *created* `tests/broker-lifecycle.test.mjs` (add/add). Resolved by unioning — deduped imports, kept all tests from both PRs. The source files merged cleanly (broker-lifecycle PRs vs #184's job/codex files are disjoint).

Resulting first-parent history (`main..HEAD`):

```
257fe66 rescue: default to background (detached worker survives turn end)   # added 2026-06-18
0c38488 apply #372: run foreground task in detached worker (survive turn/agent end)  # added 2026-06-18
9163211 docs: RESULT-FIXES.md
18d33fe apply #355: keep background jobs alive across SessionEnd
35130e4 apply #319: rescue requires Bash invocation, stop fabricated output
98b3947 apply #184: captureTurn timeout + dead-PID job reconcile + broker exit-sub
b942bba apply #343: PID-validate brokers + state lock
4da4e33 apply #300: bound sendBrokerShutdown / SessionEnd hang
```

Net diff vs `main`: 21 files changed, +1824 / −54 (the 2026-06-18 round added #372 + the rescue-default change).

---

## 6. Verification

- **Baseline (clean `main`):** 86/86 tests pass. (An apparent failure of `resolveStateDir uses a temp-backed per-workspace directory` was an artifact of running inside a live Claude Code session — `CLAUDE_PLUGIN_DATA` was exported into the env; the test passes with plugin env vars unset. Always run the suite with `CLAUDE_PLUGIN_DATA`/`CLAUDE_PLUGIN_ROOT`/`CODEX_COMPANION_SESSION_ID`/`CLAUDE_CODE_SESSION_ID` unset.)
- **After all five PRs:** **107/107 pass** (the PRs added 21 tests, all green), exit 0.
  Run with: `node --test tests/*.test.mjs` (env vars above unset).
- **End-to-end smoke of the headline fix (F3):** seeded a job stuck on `running` with a
  genuinely-dead worker PID, then ran the *real* `codex-companion.mjs status` and `result`
  CLI. Result: the job was reconciled `running → failed` **on disk**, `/codex:status` listed
  it under "Latest finished … failed", and `/codex:result` **returned** the message
  `"Tracked process PID <n> exited unexpectedly without writing a terminal status."` —
  instead of the old permanent "still running" hang.

---

## 7. Deployment (overlay onto the live Claude Code install)

Claude Code loads the plugin from `~/.claude/plugins/cache/openai-codex/codex/1.0.4/` (per
`installed_plugins.json` → `installPath`; recorded `gitCommitSha` 807e03a), which is a **plain
file copy, not a git checkout**. The patch was applied by overlaying the worktree's
`plugins/codex/` over that path:

```
rsync -a --exclude='.in_use' \
  /home/yangaar/proj/codex-plugin-cc-applyfixes/plugins/codex/ \
  /home/yangaar/.claude/plugins/cache/openai-codex/codex/1.0.4/
```

(`--exclude='.in_use'`, no `--delete` — `.in_use/` holds Claude Code's per-session refcount
markers and must be preserved. The plugin file *set* is identical between stock and patched;
only contents differ, so this is an exact mirror.)

**Important deployment facts:**
- **Version: `1.0.5-fixes.1`** (bumped 2026-06-18 from stock `1.0.4` via `scripts/bump-version.mjs`).
  This is the visible "patched build is loaded" marker: `package.json`, `package-lock.json`,
  `plugin.json`, and `marketplace.json` all carry it; the overlaid install manifest reads it; and
  the install record (`installed_plugins.json` → `plugins["codex@openai-codex"][0].version`) was
  updated to match so `/plugin` displays it. The pre-release tag keeps it distinguishable from a
  real upstream release and, being `> 1.0.4`, stops `/plugin update` from "upgrading" back to stock.
  The install **directory** is still named `…/codex/1.0.4/` (cosmetic — `installPath` points there
  and loads fine). Pre-bump record backed up at `~/proj/installed_plugins.json.bak-pre-versionbump`.
  (To confirm the patched *code* on disk independent of the version: `grep -l markDeadPidJobFailed
  ~/.claude/plugins/cache/openai-codex/codex/1.0.4/scripts/lib/job-control.mjs`.)
- **Restart Claude Code to fully load it.** Plugins' command/agent/skill/hook *definitions* are
  read at startup; sessions running at overlay time still hold stock definitions. (Note: the
  `.mjs` scripts are executed from disk at run time, so even a pre-overlay session already runs
  the patched scripts when a `/codex:*` command or hook fires — but a restart is the reliable
  way to load everything.)
- **A future `/plugin update` (or marketplace refresh) can silently overwrite the overlay** back
  to upstream 1.0.4. Symptom of reversion: results start hanging again. Re-apply the overlay.

**Restore stock 1.0.4** (backup taken before overlay):

```
tar -xzf /home/yangaar/proj/codex-stock-1.0.4-backup.tar.gz \
  -C /home/yangaar/.claude/plugins/cache/openai-codex/codex/
```

(or `/plugin uninstall codex@openai-codex` then reinstall).

---

## 8. Caveats / risk

- These are **unreviewed community PRs** (no maintainer review; only #296 — not applied — had
  CI). Applied at our own risk. Exercise real `/codex:rescue --background` →
  `/codex:status` → `/codex:result` round-trips before trusting it for load-bearing work.
- Nothing is pushed; the branch and overlay are **local only**.
- Upstream may eventually merge equivalents (or different fixes); revisit
  `openai/codex-plugin-cc` before assuming this is still the best set.

---

## 9. Artifacts / references

- **Worktree / branch:** `/home/yangaar/proj/codex-plugin-cc-applyfixes` @ `apply-result-fixes`
  (off `main` 807e03a). Branch refs live in `~/proj/codex-plugin-cc/.git`, so the branch
  (and this doc) survive in git even if the worktree dir is removed.
- **Stock backup:** `/home/yangaar/proj/codex-stock-1.0.4-backup.tar.gz`
- **Live install path:** `~/.claude/plugins/cache/openai-codex/codex/1.0.4/`
- **Applied PRs:** #300, #343, #184, #319, #355, **#372** (upstream `openai/codex-plugin-cc`).
- **Key dropped/alt PRs:** #373, #361, #296, #261, #243, #225, #218, #297, #216, #293, #249, #346.
- **Related upstream issues (still open at time of writing):** #222/#164/#202/#264 (zombie running), #183/#268 (captureTurn hang), #277 (bg review hang), #367 (worktree queued), #324/#350 (rescue stub/empty), #108/#163/#193/#286/#288 (broker leak/shutdown hang).
- **Upstream `KNOWN_ISSUES.md`** documents the broker/app-server leak (F4 background).

---

## 10. Follow-up round (2026-06-18): #372 + rescue default-to-background

### Trigger
A live `/codex:rescue` "2nd opinion" (adversarial review of a WoA hardware conclusion) died
silently mid-investigation: the job sat at `status: running` with a **dead** worker PID, log
frozen on read-only commands with no final answer and **no error trailer**. A second rescue died
the same way; a third (whose launcher stayed alive to completion) succeeded.

### F6 — foreground task killed when the launching agent exits
The rescue was a **foreground** task (`bg=None`, ~12 ms created→started = the
`runForegroundCommand` path, **no** detached worker) launched by a Claude **subagent** via a
background Bash. The subagent finished its turn and exited before Codex completed. Because the
companion process and its `codex app-server` child were in the subagent's process tree (not
OS-detached), they were reaped by signal on agent/session teardown
(`cleanupSessionJobs → terminateProcessTree` and/or plain process-tree reaping). Signal-death
writes no terminal status → frozen `running` forever.

**Why the original five didn't cover it:** #355 protects only `background:true` jobs (this was
foreground/untagged); #184 reconcile is lazy (fires on `/codex:status`/`/codex:result` read) and
only *reports* the death — it doesn't prevent it.

### Remediation applied
- **Reconciled the two stuck jobs** (`task-mqju0i2w` pid 24450, `task-mqjuv03q` pid 32295) by
  calling the patched `markDeadPidJobFailed` against the live state → both flipped
  `running → failed`, so `/codex:result` returns a clean failure instead of hanging. Surgical:
  liveness-guarded, did not touch the live broker or any alive job.
- **Applied #372** — foreground tasks now run in a detached worker (`enqueueDetachedTask` +
  `observeDetachedTask` polling). The run survives the launching agent/turn ending and the 10-min
  Bash ceiling → no more silent death; result stays retrievable via `/codex:result`. Merge had a
  single conflict in `enqueueDetachedTask`'s queued record: kept #355's `background: true` tag
  **and** #372's `pid: null` (worker pid is recorded post-spawn). The dossier's stderr-leak note
  was already resolved in the current #372 head (filters via the `isStreamableProgressLine()`
  allowlist in `job-control.mjs`, not the old `startsWith("[")` heuristic).
- **`/codex:rescue` now defaults to background** (`commands/rescue.md`): the detached run survives
  the turn; retrieve via `/codex:status` + `/codex:result`. Use `--wait` to block until done.
  (`agents/codex-rescue.md` keeps its nuanced "foreground for small/bounded, background for
  complex/long" heuristic — now safe either way because of #372.)

### Verification
Full suite **109/109**, stable across repeated runs. The one failure seen during this round was
`commands.test.mjs` pinning the old "default to foreground" prose — updated to "default to
background" to match the deliberate behavior change (test correctly caught it).

### Separate issue spotted (not the cause)
Codex plugin state is being written under the **copilot** plugin's data dir
(`…/data/copilot-github-copilot/state/…`) — `CLAUDE_PLUGIN_DATA` resolves to copilot's directory
for codex. Self-consistent (reconcile still works), but a cross-plugin env bleed worth watching.

### Overlay status
**Overlaid onto the live install on 2026-06-18** once the separate codex session was confirmed
clear (held until then, to not interrupt the running run). Install verified byte-identical to the
patched worktree; markers `observeDetachedTask`/`enqueueDetachedTask` (#372), rescue
`default to background`, and `markDeadPidJobFailed` (#184) all present; a status→result smoke on
the live install reconciles a dead-PID job correctly. **Restart Claude Code** to load the new
command/agent definitions (the rescue default-background is a command-definition change loaded at
startup; the #372 `.mjs` changes already run live from disk for new task invocations).

### ⚠️ Operational note: the test suite leaks codex processes
`node --test tests/*.test.mjs` spawns fake-codex `app-server` processes into
`/tmp/codex-plugin-test-*` (and state dirs under the plugin data dir) that are **not reaped** —
the exact leak in `KNOWN_ISSUES.md`. Running the suite repeatedly during this work left **361
leaked `node` processes + ~880 stale sandbox dirs**, since cleaned up. After running the suite,
reap them safely with a **PID + `comm=node` filtered** kill (NOT `pkill -f 'codex-plugin-test'`,
which self-matches the killing shell's own command line and dies mid-run), then
`rm -rf /tmp/codex-plugin-test-*` and the `codex-plugin-test-*` dirs under the plugin data dir.
Leave any real workspace broker (`cxc-*` with a live `--cwd`) untouched.

---

## 11. Codex self-review of the full stack + follow-up fixes (2026-06-19)

Ran Codex (`codex exec --sandbox read-only`) against the patch set — a focused review (GAP 1 +
#347) and a comprehensive review of the entire `807e03a..HEAD` stack, specifically hunting for
bad INTERACTIONS between the independently-authored PRs. (Gotcha: backgrounded `codex exec`
blocks on stdin — redirect `</dev/null`, the same hang upstream #274 fixes.)

### Fixed in commit `be050e3` (suite 116/116)
| Sev (Codex) | Finding | Fix |
|---|---|---|
| BLOCKING | `/codex:result <id>` did not reconcile dead PIDs (`resolveResultJob`) — a dead worker read "still running" forever unless `/codex:status` ran first (#184 + #347 composition gap) | reconcile active candidates before the terminal-vs-active match (`lib/job-control.mjs`) |
| BLOCKING | a queued detached worker that died before booting was unreconcilable — the job file kept `pid:null` (worker pid lives only in `state.json`), so `markDeadPidJobFailed`'s pid-match refused; stranded `--await` until timeout | accept a null job-file pid in `markDeadPidJobFailed`. (NOT writing the pid to the job file post-spawn — that would reintroduce a clobber race with the booting worker's own status write.) |
| NIT | `task --await` without `--background` was silently ignored (and `--timeout-ms`/`--poll-interval-ms` parsed-but-unused) | reject `--await` without `--background` in `handleTask` |
| SHOULD-FIX | `cleanupSessionJobs` wrote a stale state snapshot back, clobbering a worker that completed mid-cleanup | route the retention filter through `updateState` (lock + fresh load) instead of `loadState`+`saveState` |
| SHOULD-FIX | `MAX_JOBS` pruning could delete a still-active job (or its pending result) when 50 newer jobs arrive | status-aware `pruneJobs`: always keep active jobs, cap terminal separately |
| SHOULD-FIX | `rescue.md` (default background) contradicted `agents/codex-rescue.md` (prefer foreground for small) | align the agent's no-flag default to `task --background --await` |

Tests added: `resolveResultJob` reconcile + queued null-pid reconcile (`dead-pid-reconcile.test.mjs`).

### F2 review-detach — FIXED (commit `d6e3459`, suite 116/116)
The BLOCKING residual is now closed: `review`/`adversarial-review --background` routes through the
same detached worker as tasks. `handleTaskWorker` dispatches on `jobClass` (review →
`executeReviewRun`, which re-resolves the target + re-validates internally); `handleReviewCommand`
gains a `--background` branch calling `enqueueDetachedTask` (which tags the job `background:true`,
so #355 + the GAP 1 guard keep it across SessionEnd) plus `--await` (guarded by the same
`--await`-requires-`--background` rule as tasks). The foreground / `--wait` path is unchanged
(still inline `runForegroundCommand`). A backgrounded review now survives a reaped turn/session and
stays retrievable via `/codex:status` + `/codex:result`. The old "review accepts --background" test
(which asserted inline completion) was rewritten to assert detached dispatch → completion →
retrieval + the `--await` guard. `runTrackedJob` already stores `result`/`rendered` jobClass-
agnostically, so no rendering changes were needed. Reuses #372/#347 infra wholesale — no new
lifecycle concept.

### Known residuals still NOT fixed (tracked)
- **Broker can leak if the dispatching session already ended** (SHOULD-FIX): #355 defers broker shutdown while background jobs are active, but a detached worker doesn't tear the broker down when it finishes and no later SessionEnd runs. Fix = worker-side broker shutdown when no active background jobs remain (same family as the `KNOWN_ISSUES.md` leak).

### Confirmed sound by the review
State writes are lock-protected (`withStateLock`/`updateState`/`upsertJob`); broker shutdown is bounded + PID-validated (#300/#343, no conflict); foreground `task` genuinely uses the detached-worker + observer path and shares the terminal-poll logic with `--await` (correct integration direction); no dangling `enqueueBackgroundTask` references.

---

## 12. Delta review of the fixes + deploy (2026-06-19)

Codex re-reviewed the un-reviewed delta (`be050e3` the review-fixes + `d6e3459` the F2
review-detach) read-only. **No BLOCKING**; it confirmed the earlier fixes sound (null-pid
relaxation only fires from an observed-dead state PID; `resolveResultJob` reconcile keeps the
active fallback; `cleanupSessionJobs` via `updateState` has no double-lock; review jobs carry
`jobClass:"review"` and validate before enqueue). Three SHOULD-FIX applied (commit after
`d6e3459`):
- **bounded `pruneJobs`**: cap active jobs at MAX_JOBS too (was "keep all active" → unbounded if zombies never reconcile).
- **explicit worker dispatch**: `handleTaskWorker` now throws on an unknown/missing `jobClass` instead of silently running a review as a task.
- **adversarial-review `--background` test**: added (the feature claims both review types). Suite **117/117**.
- NIT skipped: the internal worker is still named `task-worker` though it runs reviews (cosmetic; error messages are already generic).

### Deployed
Bumped to **`1.0.5-fixes.2`** and **re-overlaid onto the live install** (`~/.claude/plugins/cache/openai-codex/codex/1.0.4/`) on 2026-06-19 — byte-identical to the worktree, all markers present, `installed_plugins.json` updated to match (pre-bump record backed up at `~/proj/installed_plugins.json.bak-pre-fixes2`). No live codex run was interrupted. **Restart / `/reload-plugins`** to load the new command/agent definitions; the `.mjs` changes run from disk immediately. Only the broker-teardown leak (§11) remains tracked.
