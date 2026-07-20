# Progress-aware tracked-job watchdog implementation plan

**Goal:** Replace the tracked-job wall-clock limit with a resettable inactivity watchdog, interrupt stuck turns, and prevent commentary from being reconciled as a final result.

**Architecture:** `runTrackedJob` owns a resettable watchdog and exposes an activity callback to its runner. The companion wraps its existing structured progress reporter so every event records activity. On expiry, a bounded callback interrupts the persisted app-server turn before the job is failed. The job progress updater checkpoints only finalizing output.

**Tech stack:** Node.js ESM, `node:test`, Codex app-server JSON-RPC broker.

---

### Task 1: Specify the tracked-job behavior with failing unit tests

**Files:**
- Modify: `tests/tracked-jobs-timeout.test.mjs`
- Create: `tests/tracked-jobs-progress.test.mjs`

1. Add a test showing that repeated activity lets total runtime exceed the configured threshold.
2. Change the hanging-runner test to expect an inactivity failure and one cleanup callback.
3. Add progress checkpoint tests proving commentary is ignored and finalizing assistant/review output is saved.
4. Run the focused tests and confirm they fail for the missing behavior.

### Task 2: Implement the inactivity watchdog and final-only checkpointing

**Files:**
- Modify: `plugins/codex/scripts/lib/tracked-jobs.mjs`

1. Resolve the preferred inactivity environment variable with legacy fallback.
2. Replace the single hard timer with a resettable inactivity watchdog.
3. Supply an activity callback to the runner and invoke a bounded cleanup callback on expiry.
4. Update the timeout error to describe inactivity.
5. Restrict captured results to finalizing assistant/review output.
6. Run the focused unit tests.

### Task 3: Connect structured progress and app-server interruption

**Files:**
- Modify: `plugins/codex/scripts/codex-companion.mjs`
- Modify: `tests/runtime.test.mjs`

1. Wrap foreground and worker progress handlers so each structured event resets the watchdog.
2. Add a cleanup helper that loads the latest persisted thread/turn IDs and calls `interruptAppServerTurn`.
3. Record interruption success or failure in the job log without blocking terminal failure indefinitely.
4. Add a fake-Codex integration test showing an inactive background turn is interrupted and becomes failed.
5. Run the focused runtime test.

### Task 4: Release verification

**Files:**
- Modify: version-bearing package and plugin manifest files as required by the repository release checks.

1. Bump the fixes prerelease version.
2. Run the complete test suite.
3. Run the build and version validation.
4. Inspect the final diff and worktree status for unintended changes.
