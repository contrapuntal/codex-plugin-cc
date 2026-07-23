# Detached Worker Diagnostics Implementation Plan

> **For Codex:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Preserve detached-worker failures in the job log and convert worker startup/crash paths into explicit terminal job records without retrying write-capable work.

**Architecture:** Route detached child stdout/stderr to the existing per-job log. Centralize active-job terminalization in `job-control.mjs` so dead-PID reconciliation, worker preflight errors, spawn errors, and process-level crash guards share the same race-safe state transition and checkpoint recovery behavior. Keep the existing inactivity watchdog and app-server `exitPromise` race unchanged.

**Tech Stack:** Node.js ESM, `node:test`, filesystem-backed job state, detached child processes.

---

### Task 1: Specify detached process log capture

**Files:**
- Create: `tests/detached-worker.test.mjs`
- Create: `plugins/codex/scripts/lib/detached-worker.mjs`
- Modify: `plugins/codex/scripts/codex-companion.mjs`

1. Add a test that launches a short detached child and expects both stdout and stderr in a supplied log file.
2. Run the focused test and confirm it fails because no detached-process helper exists.
3. Implement a small helper that opens the log in append mode, passes it as the child's stdout/stderr, closes the parent's descriptors, attaches a spawn-error callback, and unrefs the child.
4. Replace the companion's `stdio: "ignore"` spawn with the helper.
5. Run the focused test and confirm it passes.

### Task 2: Terminalize worker-boundary failures

**Files:**
- Modify: `tests/dead-pid-reconcile.test.mjs`
- Modify: `tests/runtime.test.mjs`
- Modify: `plugins/codex/scripts/lib/job-control.mjs`
- Modify: `plugins/codex/scripts/codex-companion.mjs`

1. Add a unit test proving a caller-supplied worker error marks only an active matching job failed and preserves captured-result recovery.
2. Add a runtime test that invokes `task-worker` with an invalid stored request and expects the queued record to become failed with the concrete preflight error.
3. Run the focused tests and confirm the new assertions fail.
4. Generalize the existing dead-PID transition into a race-safe active-job terminalizer, retaining the dead-PID wrapper and checkpoint recovery.
5. Catch errors at the `handleTaskWorker` boundary, record their exact message, and rethrow for the CLI exit status.
6. Catch synchronous and asynchronous detached spawn errors and use the same terminalizer.
7. Run the focused tests and confirm they pass.

### Task 3: Guard uncaught worker crashes

**Files:**
- Modify: `tests/detached-worker.test.mjs`
- Modify: `plugins/codex/scripts/lib/job-control.mjs`
- Modify: `plugins/codex/scripts/codex-companion.mjs`

1. Add a subprocess test that registers the crash guard, triggers an unhandled rejection, and expects exit status 1 plus a failed job record and diagnostic log line.
2. Run the focused test and confirm it fails.
3. Add one-shot `uncaughtException` and `unhandledRejection` handlers that terminalize the active job, append the concrete failure, and exit nonzero.
4. Register the guard for `task-worker` after loading its stored record, and unregister it after an orderly terminal write.
5. Run the focused test and confirm it passes.

### Task 4: Preserve nonzero execution errors

**Files:**
- Modify: `tests/tracked-jobs-timeout.test.mjs`
- Modify: `plugins/codex/scripts/lib/tracked-jobs.mjs`

1. Add a test where a runner returns a nonzero `exitStatus` and a concrete summary, then assert both persisted job views contain `errorMessage`.
2. Run the focused test and confirm it fails.
3. Derive a bounded failure message from the execution error, payload, summary, or exit status and persist it with failed terminal records.
4. Run the focused test and confirm it passes.

### Task 5: Verify integration and package metadata

**Files:**
- Modify: package version metadata and generated plugin manifests as required by the repository's version-bump command.

1. Add or exercise a fake app-server mode that exits after accepting a turn; verify the existing `exitPromise` race produces a failed job instead of a hang and the detached log retains the exit detail.
2. Run all focused lifecycle tests.
3. Run the full test suite and version consistency checks.
4. Bump the fixes build from `1.0.6-fixes.3` to `1.0.6-fixes.4` only after behavior tests pass.
5. Re-run the full suite, inspect the diff, and commit the verified change on `apply-result-fixes`.
