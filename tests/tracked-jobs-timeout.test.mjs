import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { makeTempDir } from "./helpers.mjs";
import { runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { listJobs, readJobFile, resolveJobFile } from "../plugins/codex/scripts/lib/state.mjs";

test("runTrackedJob fails an inactive runner and invokes cleanup once", async () => {
  const workspace = makeTempDir();
  const job = {
    id: "task-hang-1",
    kind: "task",
    kindLabel: "rescue",
    title: "Hung Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "test job",
    write: false,
    createdAt: new Date().toISOString()
  };

  // Hold the event loop open with a ref'd timer for the duration of this test.
  // The production timeout uses unref so it does not keep the process alive
  // when paired with a real long-running runner; in the test the hanging
  // runner has nothing keeping the loop alive on its own.
  const keepAlive = setInterval(() => {}, 1_000);

  let resolveRunner;
  const hangingRunner = () =>
    new Promise((resolve) => {
      resolveRunner = resolve;
    });
  let cleanupCalls = 0;

  try {
    await assert.rejects(
      () =>
        runTrackedJob(job, hangingRunner, {
          timeoutMs: 50,
          onInactivity: async () => {
            cleanupCalls += 1;
          }
        }),
      /inactive for .+ No structured Codex progress was received/
    );
    assert.equal(cleanupCalls, 1);

    const jobs = listJobs(workspace);
    const stored = jobs.find((entry) => entry.id === "task-hang-1");
    assert.ok(stored, "expected the hung job to be persisted");
    assert.equal(stored.status, "failed");
    assert.equal(stored.phase, "failed");
    assert.equal(stored.pid, null);
    assert.match(stored.errorMessage ?? "", /inactive for/);
  } finally {
    // Drain the leaked runner promise and free the event loop.
    resolveRunner?.({ exitStatus: 1, payload: null, rendered: "", summary: "drained" });
    clearInterval(keepAlive);
  }
});

test("runTrackedJob allows total runtime beyond the threshold while progress continues", async () => {
  const workspace = makeTempDir();
  const job = {
    id: "task-progress-1",
    kind: "task",
    kindLabel: "rescue",
    title: "Long progressing task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "test job",
    write: false,
    createdAt: new Date().toISOString()
  };

  const startedAt = Date.now();
  const result = await runTrackedJob(
    job,
    async (reportActivity) => {
      for (let index = 0; index < 5; index += 1) {
        await delay(30);
        reportActivity();
      }
      return {
        exitStatus: 0,
        threadId: "thread-progress",
        turnId: "turn-progress",
        payload: { ok: true },
        rendered: "ok",
        summary: "summary"
      };
    },
    { timeoutMs: 100 }
  );

  assert.ok(Date.now() - startedAt >= 140, "test runtime should exceed the inactivity threshold");
  assert.equal(result.exitStatus, 0);
  const stored = listJobs(workspace).find((entry) => entry.id === job.id);
  assert.equal(stored.status, "completed");
});

test("runTrackedJob still records a normal completion when the runner settles in time", async () => {
  const workspace = makeTempDir();
  const job = {
    id: "task-ok-1",
    kind: "task",
    kindLabel: "rescue",
    title: "Quick Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "test job",
    write: false,
    createdAt: new Date().toISOString()
  };

  const result = await runTrackedJob(
    job,
    () =>
      Promise.resolve({
        exitStatus: 0,
        threadId: "thread-1",
        turnId: "turn-1",
        payload: { ok: true },
        rendered: "ok",
        summary: "summary"
      }),
    { timeoutMs: 5_000 }
  );

  assert.equal(result.exitStatus, 0);
  const jobs = listJobs(workspace);
  const stored = jobs.find((entry) => entry.id === "task-ok-1");
  assert.equal(stored.status, "completed");
  assert.equal(stored.phase, "done");
  assert.equal(stored.pid, null);
});

test("runTrackedJob persists a concrete error for a nonzero execution result", async () => {
  const workspace = makeTempDir();
  const job = {
    id: "task-nonzero-1",
    kind: "task",
    kindLabel: "rescue",
    title: "Failed Task",
    workspaceRoot: workspace,
    jobClass: "task",
    summary: "test job",
    write: false,
    createdAt: new Date().toISOString()
  };

  const result = await runTrackedJob(
    job,
    () =>
      Promise.resolve({
        exitStatus: 7,
        threadId: "thread-failed",
        turnId: "turn-failed",
        payload: { error: { message: "model backend unavailable" } },
        rendered: "Codex failed: model backend unavailable",
        summary: "model backend unavailable"
      }),
    { timeoutMs: 5_000 }
  );

  assert.equal(result.exitStatus, 7);
  const stateJob = listJobs(workspace).find((entry) => entry.id === job.id);
  const jobFile = readJobFile(resolveJobFile(workspace, job.id));
  assert.equal(stateJob.status, "failed");
  assert.equal(jobFile.status, "failed");
  assert.equal(stateJob.errorMessage, "model backend unavailable");
  assert.equal(jobFile.errorMessage, "model backend unavailable");
});
