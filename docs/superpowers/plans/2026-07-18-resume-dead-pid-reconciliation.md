# Resume Dead-PID Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `task --resume-last` reconcile a dead current-session worker before deciding that another task is still running.

**Architecture:** Export the existing single-job reconciliation helper from `job-control.mjs` and reuse it in the resume lookup. Reconcile only jobs already visible to the current Claude session, re-sort after terminal timestamps change, and preserve existing captured-result recovery.

**Tech Stack:** Node.js ESM, `node:test`, Claude Code plugin manifests, rsync, SSH.

---

### Task 1: Add the Resume Regression Test

**Files:**
- Modify: `tests/runtime.test.mjs`

- [ ] **Step 1: Add a failing integration test near the existing `--resume-last` session-isolation tests**

```js
test("task --resume-last reconciles a dead current-session task before checking active tasks", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const stale = writeTrackedJob(repo, {
    id: "task-current-dead",
    status: "running",
    phase: "running",
    pid: 999_999,
    sessionId: "sess-current",
    threadId: "thr_dead",
    startedAt: "2026-03-24T20:00:00.000Z",
    updatedAt: "2026-03-24T20:05:00.000Z"
  });

  const resume = run("node", [SCRIPT, "task", "--resume-last", "continue after dead worker"], {
    cwd: repo,
    env
  });

  assert.equal(resume.status, 0, `${resume.stdout}\n${resume.stderr}`);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_dead");
  assert.equal(fakeState.lastTurnStart.prompt, "continue after dead worker");

  const stored = JSON.parse(
    fs.readFileSync(path.join(resolveStateDir(repo), "jobs", `${stale.id}.json`), "utf8")
  );
  assert.equal(stored.status, "failed");
  assert.equal(stored.pid, null);
  assert.match(stored.errorMessage, /exited unexpectedly/);
});
```

- [ ] **Step 2: Run the test and verify the current resume guard fails**

Run:

```bash
node --test --test-name-pattern="resume-last reconciles a dead current-session" tests/runtime.test.mjs
```

Expected: FAIL because the command exits nonzero and reports that `task-current-dead` is still running.

### Task 2: Reconcile Visible Jobs During Resume Lookup

**Files:**
- Modify: `plugins/codex/scripts/lib/job-control.mjs:117-137`
- Modify: `plugins/codex/scripts/codex-companion.mjs:31-47,412-427`
- Test: `tests/runtime.test.mjs`

- [ ] **Step 1: Export and consistently name the existing helper**

Change the declaration and its three internal call sites to `reconcileJobIfDead`:

```js
export function reconcileJobIfDead(workspaceRoot, job) {
  if (!job || !isActiveJobStatus(job.status)) {
    return job;
  }
  const pid = Number.isFinite(job.pid) ? job.pid : null;
  if (pid === null || isProcessAlive(pid)) {
    return job;
  }

  try {
    markDeadPidJobFailed(workspaceRoot, job.id, pid);
  } catch {
    return job;
  }

  const refreshed = readStoredJob(workspaceRoot, job.id);
  return refreshed ? { ...job, ...refreshed } : job;
}
```

- [ ] **Step 2: Import the helper into the companion**

```js
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  isStreamableProgressLine,
  readStoredJob,
  reconcileJobIfDead,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
```

- [ ] **Step 3: Reconcile and re-sort current-session jobs before the active-task guard**

```js
async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = sortJobsNewestFirst(
    filterJobsForCurrentClaudeSession(jobs).map((job) => reconcileJobIfDead(workspaceRoot, job))
  );
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}
```

- [ ] **Step 4: Run the focused test and verify it passes**

Run:

```bash
node --test --test-name-pattern="resume-last reconciles a dead current-session" tests/runtime.test.mjs
```

Expected: PASS; the fake app-server receives `thr_dead` and the stale job becomes failed.

- [ ] **Step 5: Run related regression tests**

Run:

```bash
node --test tests/dead-pid-reconcile.test.mjs tests/runtime.test.mjs
```

Expected: all tests pass.

- [ ] **Step 6: Commit the behavior change**

```bash
git add tests/runtime.test.mjs plugins/codex/scripts/lib/job-control.mjs plugins/codex/scripts/codex-companion.mjs
git commit -m "fix: reconcile dead tasks before resume"
```

### Task 3: Release `1.0.6-fixes.2`

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `plugins/codex/.claude-plugin/plugin.json`
- Modify: `.claude-plugin/marketplace.json`

- [ ] **Step 1: Update all version metadata with the repository helper**

Run:

```bash
node scripts/bump-version.mjs 1.0.6-fixes.2
```

Expected: all four version-bearing files are listed as changed.

- [ ] **Step 2: Verify version consistency and plugin structure**

Run:

```bash
node scripts/bump-version.mjs --check 1.0.6-fixes.2
claude plugin validate plugins/codex
```

Expected: version metadata matches and plugin validation passes.

- [ ] **Step 3: Run the complete suite and type/build check**

Run:

```bash
npm test
npm run build
```

Expected: every test passes and TypeScript compilation exits zero.

- [ ] **Step 4: Commit the release metadata**

```bash
git add package.json package-lock.json plugins/codex/.claude-plugin/plugin.json .claude-plugin/marketplace.json
git commit -m "bump: 1.0.6-fixes.2"
```

### Task 4: Install Locally

**Files:**
- Update installation payload: `/home/yangaar/.claude/plugins/cache/openai-codex/codex/1.0.4/`
- Modify installation record: `/home/yangaar/.claude/plugins/installed_plugins.json`

- [ ] **Step 1: Overlay the validated plugin payload while preserving `.in_use`**

Run:

```bash
rsync -avz --exclude='.in_use' plugins/codex/ /home/yangaar/.claude/plugins/cache/openai-codex/codex/1.0.4/
```

Expected: the installed manifest now reports `1.0.6-fixes.2`.

- [ ] **Step 2: Update the `codex@openai-codex` installation record with `apply_patch`**

Set the record's fields to:

```json
{
  "installPath": "/home/yangaar/.claude/plugins/cache/openai-codex/codex/1.0.4",
  "version": "1.0.6-fixes.2",
  "lastUpdated": "the current UTC timestamp",
  "gitCommitSha": "the output of git rev-parse HEAD"
}
```

Preserve `scope` and `installedAt` unchanged.

- [ ] **Step 3: Verify the local install**

Run:

```bash
node /home/yangaar/.claude/plugins/cache/openai-codex/codex/1.0.4/scripts/codex-companion.mjs --help
claude plugin list
```

Expected: the companion starts successfully and Claude lists `codex@openai-codex` as enabled at `1.0.6-fixes.2`.

### Task 5: Sync the Source Tree to Mac Studio Without Installing It

**Files:**
- Update remote source mirror: `/Volumes/MacExternalStorage/proj/codex-plugin-cc-applyfixes/`
- Do not modify remote plugin cache: `/Users/ayang/.claude/plugins/cache/openai-codex/codex/`
- Do not modify remote installation record: `/Users/ayang/.claude/plugins/installed_plugins.json`

- [ ] **Step 1: Confirm the local branch is clean and capture the Mac installed version**

Run:

```bash
git status --short
ssh -o BatchMode=yes macstudio '/usr/bin/jq -r ".plugins[\"codex@openai-codex\"][0].version" /Users/ayang/.claude/plugins/installed_plugins.json'
```

Expected: local status is clean; record the Mac version for the non-installation check.

- [ ] **Step 2: Preview and perform the source-only sync**

Run:

```bash
rsync -avz --dry-run --exclude='.git' --exclude='node_modules' --exclude='.DS_Store' /home/yangaar/proj/codex-plugin-cc-applyfixes/ macstudio:/Volumes/MacExternalStorage/proj/codex-plugin-cc-applyfixes/
rsync -avz --exclude='.git' --exclude='node_modules' --exclude='.DS_Store' /home/yangaar/proj/codex-plugin-cc-applyfixes/ macstudio:/Volumes/MacExternalStorage/proj/codex-plugin-cc-applyfixes/
```

Expected: source files update without deleting files or touching `.git`.

- [ ] **Step 3: Verify checksums, source version, and plugin validation remotely**

Run:

```bash
rsync -avz -c --dry-run --exclude='.git' --exclude='node_modules' --exclude='.DS_Store' /home/yangaar/proj/codex-plugin-cc-applyfixes/ macstudio:/Volumes/MacExternalStorage/proj/codex-plugin-cc-applyfixes/
ssh -o BatchMode=yes macstudio 'cd /Volumes/MacExternalStorage/proj/codex-plugin-cc-applyfixes && /Users/ayang/.nvm/versions/node/v22.22.2/bin/node scripts/bump-version.mjs --check 1.0.6-fixes.2 && /Users/ayang/.local/bin/claude plugin validate plugins/codex'
```

Expected: checksum dry run lists no files, version metadata matches, and validation passes.

- [ ] **Step 4: Prove the Mac installed plugin was not changed**

Run the same remote `jq` command from Step 1 and verify the installed version and install path are unchanged.
