import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  readJobFile,
  resolveJobFile,
  writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";
import { createJobProgressUpdater } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

function seedRunningJob(workspace, id) {
  writeJobFile(workspace, id, {
    id,
    kind: "task",
    status: "running",
    phase: "starting",
    workspaceRoot: workspace
  });
}

test("job progress checkpoints only a finalizing assistant message", () => {
  const workspace = makeTempDir();
  const jobId = "task-checkpoint-assistant";
  seedRunningJob(workspace, jobId);
  const update = createJobProgressUpdater(workspace, jobId);

  update({
    message: "Assistant commentary",
    phase: "working",
    logTitle: "Assistant message",
    logBody: "I am still investigating."
  });

  let stored = readJobFile(resolveJobFile(workspace, jobId));
  assert.equal(stored.capturedResult, undefined);

  update({
    message: "Assistant final answer",
    phase: "finalizing",
    logTitle: "Assistant message",
    logBody: "The task is complete."
  });

  stored = readJobFile(resolveJobFile(workspace, jobId));
  assert.equal(stored.capturedResult.text, "The task is complete.");
  assert.ok(stored.capturedResult.capturedAt);
});

test("job progress checkpoints review output only while finalizing", () => {
  const workspace = makeTempDir();
  const jobId = "review-checkpoint-output";
  seedRunningJob(workspace, jobId);
  const update = createJobProgressUpdater(workspace, jobId);

  update({
    message: "Review draft",
    phase: "reviewing",
    logTitle: "Review output",
    logBody: "Draft finding"
  });
  assert.equal(readJobFile(resolveJobFile(workspace, jobId)).capturedResult, undefined);

  update({
    message: "Review complete",
    phase: "finalizing",
    logTitle: "Review output",
    logBody: "Final finding"
  });
  assert.equal(readJobFile(resolveJobFile(workspace, jobId)).capturedResult.text, "Final finding");
});
