import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  markActiveJobFailed,
  markDeadPidJobFailed,
  readStoredJob,
  resolveResultJob
} from "../plugins/codex/scripts/lib/job-control.mjs";
import { ensureStateDir, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

// Pick a PID that is virtually guaranteed to be dead. PID 999999 is well above
// the default macOS/Linux pid_max for short-lived workloads.
const DEAD_PID = 999_999;

// Stamp test jobs with the inherited session id (if any) so they survive
// filterJobsForCurrentSession when running under Claude Code's harness.
const TEST_SESSION_ID = process.env.CODEX_COMPANION_SESSION_ID ?? null;

function seedRunningJobWithDeadPid(workspace, jobId, pid = DEAD_PID) {
  ensureStateDir(workspace);
  const record = {
    id: jobId,
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "test job",
    write: false,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    status: "running",
    phase: "running",
    pid,
    logFile: null,
    ...(TEST_SESSION_ID ? { sessionId: TEST_SESSION_ID } : {})
  };
  writeJobFile(workspace, jobId, record);
  upsertJob(workspace, record);
}

test("markDeadPidJobFailed transitions a running job to failed", () => {
  const workspace = makeTempDir();
  seedRunningJobWithDeadPid(workspace, "task-deadpid-1");

  const reconciled = markDeadPidJobFailed(workspace, "task-deadpid-1", DEAD_PID);
  assert.equal(reconciled, true);

  const snapshot = buildSingleJobSnapshot(workspace, "task-deadpid-1");
  assert.equal(snapshot.job.status, "failed");
  assert.equal(snapshot.job.phase, "failed");
  assert.equal(snapshot.job.pid, null);
  assert.match(snapshot.job.errorMessage ?? "", /exited unexpectedly/);
});

test("markActiveJobFailed persists a concrete worker failure for an active matching job", () => {
  const workspace = makeTempDir();
  seedRunningJobWithDeadPid(workspace, "task-worker-failure", process.pid);

  const reconciled = markActiveJobFailed(
    workspace,
    "task-worker-failure",
    process.pid,
    "Detached worker failed before startup: invalid request payload."
  );
  assert.equal(reconciled, true);

  const snapshot = buildSingleJobSnapshot(workspace, "task-worker-failure");
  assert.equal(snapshot.job.status, "failed");
  assert.equal(snapshot.job.phase, "failed");
  assert.equal(snapshot.job.pid, null);
  assert.equal(
    snapshot.job.errorMessage,
    "Detached worker failed before startup: invalid request payload."
  );
});

test("markDeadPidJobFailed is a no-op when the job already finished", () => {
  const workspace = makeTempDir();
  ensureStateDir(workspace);
  const finishedRecord = {
    id: "task-finished",
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "test job",
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    status: "completed",
    phase: "done",
    pid: null,
    ...(TEST_SESSION_ID ? { sessionId: TEST_SESSION_ID } : {})
  };
  writeJobFile(workspace, "task-finished", finishedRecord);
  upsertJob(workspace, finishedRecord);

  const reconciled = markDeadPidJobFailed(workspace, "task-finished", DEAD_PID);
  assert.equal(reconciled, false);

  const snapshot = buildSingleJobSnapshot(workspace, "task-finished");
  assert.equal(snapshot.job.status, "completed");
});

test("markDeadPidJobFailed refuses to overwrite a job whose PID has rotated", () => {
  const workspace = makeTempDir();
  // Use the current process PID so the job's stored PID is alive and the
  // snapshot reconciler does not interfere with what we are testing here.
  seedRunningJobWithDeadPid(workspace, "task-rotated", process.pid);

  // Caller saw 999999 as dead, but the job is now tracking a different PID.
  const reconciled = markDeadPidJobFailed(workspace, "task-rotated", DEAD_PID);
  assert.equal(reconciled, false);

  const snapshot = buildSingleJobSnapshot(workspace, "task-rotated");
  assert.equal(snapshot.job.status, "running");
});

test("buildSingleJobSnapshot reconciles a running job with a dead PID without --wait", () => {
  const workspace = makeTempDir();
  seedRunningJobWithDeadPid(workspace, "task-snapshot-dead");

  const snapshot = buildSingleJobSnapshot(workspace, "task-snapshot-dead");
  assert.equal(snapshot.job.status, "failed");
  assert.equal(snapshot.job.phase, "failed");
  assert.match(snapshot.job.errorMessage ?? "", /exited unexpectedly/);
});

test("buildStatusSnapshot moves dead-pid jobs out of the running list", () => {
  const workspace = makeTempDir();
  seedRunningJobWithDeadPid(workspace, "task-status-dead");

  // Pass an env without a session id so filterJobsForCurrentSession does not
  // exclude our seeded jobs (the test runner inherits CODEX_COMPANION_SESSION_ID
  // from Claude Code).
  const snapshot = buildStatusSnapshot(workspace, { env: {} });
  assert.equal(snapshot.running.length, 0);
  assert.equal(snapshot.latestFinished?.id, "task-status-dead");
  assert.equal(snapshot.latestFinished?.status, "failed");
});

test("buildStatusSnapshot leaves a running job alone when its PID is alive", () => {
  const workspace = makeTempDir();
  seedRunningJobWithDeadPid(workspace, "task-status-alive", process.pid);

  const snapshot = buildStatusSnapshot(workspace, { env: {} });
  assert.equal(snapshot.running.length, 1);
  assert.equal(snapshot.running[0].id, "task-status-alive");
  assert.equal(snapshot.running[0].status, "running");
});

test("buildStatusSnapshot surfaces a reconciled dead-pid job even when newer completed jobs would push it past maxJobs", () => {
  const workspace = makeTempDir();
  ensureStateDir(workspace);

  // Seed a stale running job whose updatedAt is older than every other entry.
  // After reconciliation its updatedAt is bumped to now, so without a re-sort
  // it would keep its old position at the tail of the list and disappear under
  // the maxJobs slice. This is the codex bot's exact PR184 scenario.
  const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const staleRunning = {
    id: "task-stale-running",
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "stale",
    createdAt: oldIso,
    startedAt: oldIso,
    updatedAt: oldIso,
    status: "running",
    phase: "running",
    pid: DEAD_PID,
    logFile: null,
    ...(TEST_SESSION_ID ? { sessionId: TEST_SESSION_ID } : {})
  };
  writeJobFile(workspace, staleRunning.id, staleRunning);
  upsertJob(workspace, staleRunning);

  // Add 10 newer completed jobs, all with timestamps after the stale one.
  for (let i = 0; i < 10; i += 1) {
    const completedAt = new Date(Date.now() - (10 - i) * 60_000).toISOString();
    const completed = {
      id: `task-completed-${i}`,
      kind: "task",
      kindLabel: "rescue",
      title: "Codex Task",
      workspaceRoot: workspace,
      jobClass: "task",
      summary: `completed-${i}`,
      createdAt: completedAt,
      startedAt: completedAt,
      updatedAt: completedAt,
      completedAt,
      status: "completed",
      phase: "done",
      pid: null,
      logFile: null,
      ...(TEST_SESSION_ID ? { sessionId: TEST_SESSION_ID } : {})
    };
    writeJobFile(workspace, completed.id, completed);
    upsertJob(workspace, completed);
  }

  const snapshot = buildStatusSnapshot(workspace, { env: {}, maxJobs: 8 });
  assert.equal(snapshot.running.length, 0, "reconciled dead job must leave the running list");

  const surfaced =
    snapshot.latestFinished?.id === "task-stale-running" ||
    snapshot.recent.some((job) => job.id === "task-stale-running");
  assert.ok(surfaced, "reconciled dead job must appear in latestFinished or recent");
});

test("resolveResultJob reconciles a running job with a dead PID instead of reporting 'still running'", () => {
  const workspace = makeTempDir();
  seedRunningJobWithDeadPid(workspace, "task-result-dead");

  // Before the fix, /codex:result matched the running job and threw "still
  // running" forever (a dead worker only surfaced via /codex:status). Now the
  // result path reconciles dead PIDs first and returns the failed terminal job.
  const { job } = resolveResultJob(workspace, "task-result-dead");
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage ?? "", /exited unexpectedly/);
});

test("markDeadPidJobFailed reconciles a queued job whose job-file PID is null (worker died before booting)", () => {
  const workspace = makeTempDir();
  ensureStateDir(workspace);
  const base = {
    id: "task-queued-nullpid",
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "queued",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    status: "queued",
    phase: "queued",
    background: true,
    logFile: null,
    ...(TEST_SESSION_ID ? { sessionId: TEST_SESSION_ID } : {})
  };
  // The job FILE keeps pid:null (written pre-spawn to avoid clobbering the
  // worker's own status writes); the state index carries the worker PID (written
  // post-spawn). Here the worker died before runTrackedJob rewrote the file.
  writeJobFile(workspace, base.id, { ...base, pid: null });
  upsertJob(workspace, { ...base, pid: DEAD_PID });

  const reconciled = markDeadPidJobFailed(workspace, base.id, DEAD_PID);
  assert.equal(reconciled, true);

  const snapshot = buildSingleJobSnapshot(workspace, base.id);
  assert.equal(snapshot.job.status, "failed");
});

test("a dead-pid job that captured Codex's result reconciles to COMPLETED, not failed", () => {
  const workspace = makeTempDir();
  ensureStateDir(workspace);
  const old = new Date(Date.now() - 60_000).toISOString();
  const record = {
    id: "task-captured-then-died",
    kind: "task",
    kindLabel: "rescue",
    title: "Codex Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "captured then died",
    createdAt: old,
    startedAt: old,
    updatedAt: old,
    status: "running",
    phase: "finalizing",
    pid: DEAD_PID,
    logFile: null,
    // Checkpoint written by createJobProgressUpdater when Codex emitted its answer,
    // just before the worker died without writing the terminal status.
    capturedResult: { text: "VERDICT: RISK — the final answer Codex produced", capturedAt: old },
    ...(TEST_SESSION_ID ? { sessionId: TEST_SESSION_ID } : {})
  };
  writeJobFile(workspace, record.id, record);
  upsertJob(workspace, record);

  const reconciled = markDeadPidJobFailed(workspace, record.id, DEAD_PID);
  assert.equal(reconciled, true);

  const stored = readStoredJob(workspace, record.id);
  assert.equal(stored.status, "completed", "captured-result job must reconcile to completed");
  assert.equal(stored.recoveredFromCheckpoint, true);
  assert.match(stored.rendered ?? "", /VERDICT: RISK/);

  // /codex:result picks it up as a finished job (not "still running" / failed).
  const { job } = resolveResultJob(workspace, record.id);
  assert.equal(job.status, "completed");
});
