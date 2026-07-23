import fs from "node:fs";

import { getSessionRuntimeStatus } from "./codex.mjs";
import { getConfig, listJobs, readJobFile, resolveJobFile, upsertJob, writeJobFile } from "./state.mjs";
import { isProcessAlive } from "./process.mjs";
import { appendLogLine, SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

/**
 * Marks an active job as failed with a caller-supplied error.
 * Re-reads the latest persisted state from disk before writing to guard
 * against races where the job completes legitimately at the same moment.
 *
 * @param {string} workspaceRoot
 * @param {string} jobId
 * @param {number|null} pid - The worker PID associated with the failure
 * @param {string} errorMessage
 * @returns {boolean} true if the job was reconciled, false if skipped
 */
export function markActiveJobFailed(workspaceRoot, jobId, pid, errorMessage) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);

  let latestJob;
  try {
    latestJob = readJobFile(jobFile);
  } catch {
    return false;
  }

  // Only overwrite active states; never downgrade completed/failed/cancelled.
  if (!isActiveJobStatus(latestJob.status)) {
    return false;
  }

  // Only overwrite if the persisted PID still matches the worker we observed.
  // This guards against a job that legitimately restarted with a new PID between
  // our liveness probe and the write. A queued detached job whose worker died
  // before booting has a null job-file PID (the worker PID lives only in
  // state.json, written post-spawn to avoid clobbering the worker's own status
  // writes); accept that case so such jobs still reconcile instead of stranding
  // `task --background --await` until timeout (#347 + queued-worker-death).
  if (
    (pid == null && latestJob.pid != null) ||
    (pid != null && latestJob.pid != null && latestJob.pid !== pid)
  ) {
    return false;
  }

  const completedAt = new Date().toISOString();

  // If the worker captured Codex's final result before it died (a checkpoint
  // written by createJobProgressUpdater the moment Codex emitted its answer),
  // surface the job as COMPLETED with that answer rather than failed — the run
  // genuinely finished; only the terminal-status write was lost (e.g. laptop
  // sleep / dropped app-server stream / completion-handling hang).
  const captured = latestJob.capturedResult;
  if (captured && typeof captured.text === "string" && captured.text.trim().length > 0) {
    const recoveredPatch = {
      status: "completed",
      phase: "done",
      pid: null,
      completedAt,
      updatedAt: completedAt,
      rendered:
        typeof latestJob.rendered === "string" && latestJob.rendered.length > 0
          ? latestJob.rendered
          : captured.text,
      recoveredFromCheckpoint: true
    };
    writeJobFile(workspaceRoot, jobId, { ...latestJob, ...recoveredPatch });
    upsertJob(workspaceRoot, { id: jobId, ...recoveredPatch });
    return true;
  }

  // writeJobFile is a raw write; bump updatedAt explicitly so that a re-sort
  // after reconciliation moves the freshly-failed job to the front of the
  // newest-first list (otherwise it stays in its pre-reconciliation slot and
  // can be dropped by the maxJobs slice in buildStatusSnapshot).
  const failedPatch = {
    status: "failed",
    phase: "failed",
    pid: null,
    errorMessage,
    completedAt,
    updatedAt: completedAt
  };

  writeJobFile(workspaceRoot, jobId, {
    ...latestJob,
    ...failedPatch
  });

  upsertJob(workspaceRoot, {
    id: jobId,
    ...failedPatch
  });

  return true;
}

/**
 * Marks a job as failed when its tracked process has died unexpectedly.
 *
 * @param {string} workspaceRoot
 * @param {string} jobId
 * @param {number} pid - The PID we observed as dead
 * @returns {boolean} true if the job was reconciled, false if skipped
 */
export function markDeadPidJobFailed(workspaceRoot, jobId, pid) {
  return markActiveJobFailed(
    workspaceRoot,
    jobId,
    pid,
    `Tracked process PID ${pid} exited unexpectedly without writing a terminal status.`
  );
}

function describeWorkerCrash(reason) {
  if (reason instanceof Error) {
    return reason.message || reason.name;
  }
  return String(reason ?? "unknown failure");
}

/**
 * Installs last-resort process guards for a detached worker. The handlers use
 * synchronous state/log writes and then terminate immediately so an otherwise
 * fatal error cannot strand the job in an active state.
 *
 * @param {{workspaceRoot: string, jobId: string, logFile?: string|null, pid?: number}} options
 * @returns {() => void} removes the installed handlers
 */
export function registerWorkerCrashGuard(options) {
  const pid = options.pid ?? process.pid;
  let handlingCrash = false;

  const handleCrash = (kind, reason) => {
    if (handlingCrash) {
      process.exit(1);
    }
    handlingCrash = true;

    const errorMessage = `Detached worker ${kind}: ${describeWorkerCrash(reason)}`;
    try {
      markActiveJobFailed(options.workspaceRoot, options.jobId, pid, errorMessage);
    } catch {
      // The original crash remains authoritative even if state persistence fails.
    }
    try {
      appendLogLine(options.logFile ?? null, errorMessage);
      if (reason instanceof Error && reason.stack) {
        appendLogLine(options.logFile ?? null, reason.stack);
      }
    } catch {
      // Never obscure the original worker crash with a diagnostic write error.
    }
    process.exit(1);
  };

  const onUncaughtException = (error) => handleCrash("uncaught exception", error);
  const onUnhandledRejection = (reason) => handleCrash("unhandled rejection", reason);
  process.once("uncaughtException", onUncaughtException);
  process.once("unhandledRejection", onUnhandledRejection);

  return () => {
    process.off("uncaughtException", onUncaughtException);
    process.off("unhandledRejection", onUnhandledRejection);
  };
}

/**
 * If a job is still marked active but its tracked PID is dead, reconcile it
 * to failed and return the updated record. Otherwise return the original.
 *
 * Called from every status read path so a single status query is enough to
 * surface dead workers - no need to wait for a polling watcher.
 *
 * @param {string} workspaceRoot
 * @param {object} job
 * @returns {object}
 */
export function reconcileJobIfDead(workspaceRoot, job) {
  if (!job || !isActiveJobStatus(job.status)) {
    return job;
  }
  const pid = Number.isFinite(job.pid) ? job.pid : null;
  if (pid === null) {
    return job;
  }
  if (isProcessAlive(pid)) {
    return job;
  }

  try {
    markDeadPidJobFailed(workspaceRoot, job.id, pid);
  } catch {
    // Never let reconciliation errors crash a status read.
    return job;
  }

  // Re-read so the caller sees the reconciled fields.
  const refreshed = readStoredJob(workspaceRoot, job.id);
  return refreshed ? { ...job, ...refreshed } : job;
}

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Reasoning summary", "Review output"].includes(line) ||
    /^Subagent .+ message$/.test(line) ||
    /^Subagent .+ reasoning summary$/.test(line)
  );
}

// A progress entry is written by appendLogLine as `[<ISO-8601>] message`, where
// the timestamp comes from nowIso() (`new Date().toISOString()`). Match that
// exact prefix — not a bare `[` — so block bodies that merely *start* with a
// bracket (a markdown reference like `[1] ...`, a `[P2] ...` line, or a JSON
// array in Codex's answer) are not mistaken for progress and streamed (#372).
const LOG_TIMESTAMP_PREFIX = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\]\s/;

// True for a raw log line that is a streamable progress message — i.e. a
// timestamped entry that is not a block title. Block bodies (the assistant
// message, the final output, reasoning, etc.) are written as continuation lines
// without the timestamp prefix and return false, so callers tailing the log for
// live progress do not echo the full result (which is rendered on stdout).
export function isStreamableProgressLine(line) {
  if (typeof line !== "string" || !LOG_TIMESTAMP_PREFIX.test(line)) {
    return false;
  }
  const stripped = stripLogPrefix(line);
  return Boolean(stripped) && !isProgressBlockTitle(stripped);
}

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) {
    return [];
  }

  const lines = fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));

  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting codex") || line.startsWith("thread ready") || line.startsWith("turn started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching:") || line.startsWith("calling ") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("starting collaboration tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("applying ") || line.startsWith("file changes ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("codex error:") || line.startsWith("failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const enriched = {
    ...job,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

export function readStoredJob(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

function matchJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  }

  throw new Error(`No job found for "${reference}". Run /codex:status to list known jobs.`);
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const rawJobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), options));
  // Reconcile any active jobs whose tracked PID is dead before partitioning,
  // so a single status read surfaces stuck workers immediately. Re-sort after
  // reconciliation because markDeadPidJobFailed bumps updatedAt to now, which
  // means a stale `running` job that lived near the end of the pre-sort list
  // must move to the front to survive the maxJobs slice below.
  const jobs = sortJobsNewestFirst(rawJobs.map((job) => reconcileJobIfDead(workspaceRoot, job)));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => isActiveJobStatus(job.status))
    .map((job) => enrichJob(job, { maxProgressLines }));

  const latestFinishedRaw = jobs.find((job) => !isActiveJobStatus(job.status)) ?? null;
  const latestFinished = latestFinishedRaw ? enrichJob(latestFinishedRaw, { maxProgressLines }) : null;

  const recent = (options.all ? jobs : jobs.slice(0, maxJobs))
    .filter((job) => !isActiveJobStatus(job.status) && job.id !== latestFinished?.id)
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    sessionRuntime: getSessionRuntimeStatus(options.env, workspaceRoot),
    running,
    latestFinished,
    recent,
    needsReview: Boolean(config.stopReviewGate)
  };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const selected = matchJobReference(jobs, reference);
  if (!selected) {
    throw new Error(`No job found for "${reference}". Run /codex:status to inspect known jobs.`);
  }

  const reconciled = reconcileJobIfDead(workspaceRoot, selected);

  return {
    workspaceRoot,
    job: enrichJob(reconciled, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const rawJobs = sortJobsNewestFirst(reference ? listJobs(workspaceRoot) : filterJobsForCurrentSession(listJobs(workspaceRoot)));
  // Reconcile dead-PID active jobs BEFORE deciding terminal-vs-active, so
  // `/codex:result` surfaces a terminal result instead of reporting "still
  // running" forever when the worker has died without writing a terminal status.
  // The status read paths already reconcile; result must too (#184 + #347
  // composition gap — a dead worker otherwise strands result until a status read).
  const jobs = rawJobs.map((job) => reconcileJobIfDead(workspaceRoot, job));
  const selected = matchJobReference(
    jobs,
    reference,
    (job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled"
  );

  if (selected) {
    return { workspaceRoot, job: selected };
  }

  const active = matchJobReference(jobs, reference, (job) => job.status === "queued" || job.status === "running");
  if (active) {
    throw new Error(`Job ${active.id} is still ${active.status}. Check /codex:status and try again once it finishes.`);
  }

  if (reference) {
    throw new Error(`No finished job found for "${reference}". Run /codex:status to inspect active jobs.`);
  }

  throw new Error("No finished Codex jobs found for this repository yet.");
}

export function resolveCancelableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  if (reference) {
    const selected = matchJobReference(activeJobs, reference);
    if (!selected) {
      throw new Error(`No active job found for "${reference}".`);
    }
    return { workspaceRoot, job: selected };
  }

  const sessionScopedActiveJobs = filterJobsForCurrentSession(activeJobs, options);

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error("Multiple Codex jobs are active. Pass a job id to /codex:cancel.");
  }

  if (getCurrentSessionId(options)) {
    throw new Error("No active Codex jobs to cancel for this session.");
  }

  throw new Error("No active Codex jobs to cancel.");
}
