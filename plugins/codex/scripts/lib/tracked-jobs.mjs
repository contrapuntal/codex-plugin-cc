import fs from "node:fs";
import process from "node:process";

import { readJobFile, resolveJobFile, resolveJobLogFile, upsertJob, writeJobFile } from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

// A tracked job may run indefinitely while Codex keeps emitting structured
// progress. This threshold only bounds how long the runner may remain silent.
const DEFAULT_JOB_INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_INACTIVITY_CLEANUP_TIMEOUT_MS = 5_000;
const MAX_EXECUTION_ERROR_MESSAGE_LENGTH = 2_000;

function resolveJobInactivityTimeoutMs(options = {}) {
  if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    return options.timeoutMs;
  }
  const env = options.env ?? process.env;
  const fromInactivityEnv = Number(env.CODEX_COMPANION_JOB_INACTIVITY_TIMEOUT_MS);
  if (Number.isFinite(fromInactivityEnv) && fromInactivityEnv > 0) {
    return fromInactivityEnv;
  }
  // Preserve existing installations that already override the old hard limit.
  const fromLegacyEnv = Number(env.CODEX_COMPANION_JOB_TIMEOUT_MS);
  if (Number.isFinite(fromLegacyEnv) && fromLegacyEnv > 0) {
    return fromLegacyEnv;
  }
  return DEFAULT_JOB_INACTIVITY_TIMEOUT_MS;
}

function formatDuration(timeoutMs) {
  if (timeoutMs < 1_000) {
    return `${timeoutMs}ms`;
  }
  return `${Math.round(timeoutMs / 1_000)}s`;
}

async function runBoundedCleanup(cleanup, timeoutMs) {
  if (typeof cleanup !== "function") {
    return;
  }

  let timeoutHandle = null;
  try {
    await Promise.race([
      Promise.resolve().then(cleanup),
      new Promise((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(`Inactivity cleanup did not finish within ${formatDuration(timeoutMs)}.`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    // Checkpoint only terminal root output. Root assistant commentary uses the
    // same title but does not have the finalizing phase; treating it as a final
    // result can falsely complete a dead or interrupted worker during recovery.
    if (
      normalized.phase === "finalizing" &&
      normalized.logBody &&
      (normalized.logTitle === "Assistant message" || normalized.logTitle === "Review output")
    ) {
      patch.capturedResult = { text: normalized.logBody, capturedAt: nowIso() };
      changed = true;
    }

    if (!changed) {
      return;
    }

    upsertJob(workspaceRoot, patch);

    const jobFile = resolveJobFile(workspaceRoot, jobId);
    if (!fs.existsSync(jobFile)) {
      return;
    }

    const storedJob = readJobFile(jobFile);
    writeJobFile(workspaceRoot, jobId, {
      ...storedJob,
      ...patch
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

function readStoredJobOrNull(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

function deriveExecutionErrorMessage(execution) {
  const candidates = [
    execution?.errorMessage,
    execution?.payload?.error?.message,
    execution?.payload?.message,
    execution?.summary,
    execution?.rendered
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) {
      continue;
    }
    const normalized = candidate.trim();
    if (normalized.length <= MAX_EXECUTION_ERROR_MESSAGE_LENGTH) {
      return normalized;
    }
    return `${normalized.slice(0, MAX_EXECUTION_ERROR_MESSAGE_LENGTH - 3)}...`;
  }
  return `Codex execution exited with status ${execution?.exitStatus ?? "unknown"}.`;
}

export async function runTrackedJob(job, runner, options = {}) {
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    logFile: options.logFile ?? job.logFile ?? null
  };
  writeJobFile(job.workspaceRoot, job.id, runningRecord);
  upsertJob(job.workspaceRoot, runningRecord);

  const timeoutMs = resolveJobInactivityTimeoutMs(options);
  let timeoutHandle = null;
  let inactive = false;
  let settled = false;
  let rejectForInactivity;
  let inactivityError = null;
  const timeoutPromise = new Promise((_resolve, reject) => {
    rejectForInactivity = reject;
  });

  const armInactivityWatchdog = () => {
    if (inactive || settled) {
      return;
    }
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    timeoutHandle = setTimeout(() => {
      inactive = true;
      timeoutHandle = null;
      inactivityError = new Error(
        `Tracked job ${job.id} was inactive for ${formatDuration(timeoutMs)}. ` +
          "No structured Codex progress was received. " +
          "Set CODEX_COMPANION_JOB_INACTIVITY_TIMEOUT_MS to adjust."
      );
      rejectForInactivity(inactivityError);
    }, timeoutMs);
    timeoutHandle.unref?.();
  };

  const reportActivity = () => {
    armInactivityWatchdog();
  };

  armInactivityWatchdog();

  try {
    const execution = await Promise.race([Promise.resolve().then(() => runner(reportActivity)), timeoutPromise]);
    settled = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
    const errorMessage =
      completionStatus === "failed" ? deriveExecutionErrorMessage(execution) : null;
    const completedAt = nowIso();
    writeJobFile(job.workspaceRoot, job.id, {
      ...runningRecord,
      status: completionStatus,
      threadId: execution.threadId ?? null,
      turnId: execution.turnId ?? null,
      pid: null,
      phase: completionStatus === "completed" ? "done" : "failed",
      completedAt,
      errorMessage,
      result: execution.payload,
      rendered: execution.rendered
    });
    upsertJob(job.workspaceRoot, {
      id: job.id,
      status: completionStatus,
      threadId: execution.threadId ?? null,
      turnId: execution.turnId ?? null,
      summary: execution.summary,
      phase: completionStatus === "completed" ? "done" : "failed",
      pid: null,
      completedAt,
      errorMessage
    });
    appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    settled = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (error === inactivityError) {
      try {
        await runBoundedCleanup(
          options.onInactivity,
          Number.isFinite(options.cleanupTimeoutMs) && options.cleanupTimeoutMs > 0
            ? options.cleanupTimeoutMs
            : DEFAULT_INACTIVITY_CLEANUP_TIMEOUT_MS
        );
      } catch (cleanupError) {
        appendLogLine(
          options.logFile ?? job.logFile ?? null,
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        );
      }
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const existing = readStoredJobOrNull(job.workspaceRoot, job.id) ?? runningRecord;
    const completedAt = nowIso();
    writeJobFile(job.workspaceRoot, job.id, {
      ...existing,
      status: "failed",
      phase: "failed",
      errorMessage,
      pid: null,
      completedAt,
      logFile: options.logFile ?? job.logFile ?? existing.logFile ?? null
    });
    upsertJob(job.workspaceRoot, {
      id: job.id,
      status: "failed",
      phase: "failed",
      pid: null,
      errorMessage,
      completedAt
    });
    throw error;
  }
}
