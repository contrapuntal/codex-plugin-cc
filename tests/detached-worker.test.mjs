import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

import { spawnDetachedProcess } from "../plugins/codex/scripts/lib/detached-worker.mjs";
import { readStoredJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { ensureStateDir, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { makeTempDir, run } from "./helpers.mjs";

test("spawnDetachedProcess appends child stdout and stderr to the job log", async () => {
  const workspace = makeTempDir();
  const logFile = path.join(workspace, "worker.log");

  const child = spawnDetachedProcess(
    process.execPath,
    ["-e", "process.stdout.write('worker stdout\\n'); process.stderr.write('worker stderr\\n')"],
    {
      cwd: workspace,
      env: process.env,
      logFile
    }
  );

  const [status] = await once(child, "close");
  assert.equal(status, 0);
  assert.equal(fs.readFileSync(logFile, "utf8"), "worker stdout\nworker stderr\n");
});

test("spawnDetachedProcess reports asynchronous spawn errors", async () => {
  const workspace = makeTempDir();
  const logFile = path.join(workspace, "worker.log");

  const error = await new Promise((resolve) => {
    spawnDetachedProcess(
      "codex-plugin-cc-command-that-does-not-exist",
      [],
      {
        cwd: workspace,
        env: process.env,
        logFile,
        onError: resolve
      }
    );
  });

  assert.match(error.message, /ENOENT/);
});

test("worker crash guard terminalizes an unhandled rejection", () => {
  const workspace = makeTempDir();
  const jobId = "task-unhandled-rejection";
  const logFile = path.join(workspace, "worker.log");
  const record = {
    id: jobId,
    kind: "task",
    jobClass: "task",
    workspaceRoot: workspace,
    status: "running",
    phase: "running",
    pid: null,
    logFile,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  ensureStateDir(workspace);
  writeJobFile(workspace, jobId, record);
  upsertJob(workspace, record);

  const jobControlUrl = pathToFileURL(
    path.resolve("plugins/codex/scripts/lib/job-control.mjs")
  ).href;
  const source = [
    `import { registerWorkerCrashGuard } from ${JSON.stringify(jobControlUrl)};`,
    `registerWorkerCrashGuard(${JSON.stringify({ workspaceRoot: workspace, jobId, logFile })});`,
    `Promise.reject(new Error("synthetic worker rejection"));`,
    `setInterval(() => {}, 1000);`
  ].join("\n");
  const result = run(process.execPath, ["--input-type=module", "-e", source], {
    cwd: workspace
  });

  assert.equal(result.status, 1, result.stderr);
  const stored = readStoredJob(workspace, jobId);
  assert.equal(stored.status, "failed");
  assert.equal(stored.pid, null);
  assert.match(stored.errorMessage, /unhandled rejection: synthetic worker rejection/);
  assert.match(fs.readFileSync(logFile, "utf8"), /synthetic worker rejection/);
});
