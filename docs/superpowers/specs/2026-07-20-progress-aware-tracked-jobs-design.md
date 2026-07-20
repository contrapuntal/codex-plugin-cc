# Progress-aware tracked-job watchdog

## Problem

Tracked Codex jobs currently have a 30-minute wall-clock timeout. That limit can terminate healthy, long-running Sol/xHigh work even while Codex is continuing to emit progress. The timeout is implemented with `Promise.race`, so the worker can also remain alive after the tracked job is marked failed.

The current progress checkpoint additionally treats any root assistant message as a recoverable final result. Commentary can therefore be mistaken for a completed answer if the worker later disappears.

An audit of 50 recent Mac Studio jobs found no progress-to-progress gap over 30 minutes. The longest clean gap was 7.6 minutes and the longest Sol/xHigh gap was 5.0 minutes. The only exact 30-minute silent interval followed a resume that became ready and then emitted no further progress. This supports an inactivity watchdog without imposing a total runtime cap.

## Approved behavior

- A tracked job may run for an unlimited total duration.
- The default inactivity threshold remains 30 minutes.
- Every structured progress event emitted by the Codex runner resets the inactivity watchdog.
- If no structured progress arrives before the threshold, the worker attempts to interrupt the active app-server turn before recording a failed terminal status.
- Only a root final answer or final review output is saved as a recoverable result. Commentary is never treated as a completed result.

## Timeout configuration

`CODEX_COMPANION_JOB_INACTIVITY_TIMEOUT_MS` is the preferred configuration variable. The existing `CODEX_COMPANION_JOB_TIMEOUT_MS` remains a compatibility fallback so current installations do not silently lose their override. Programmatic `timeoutMs` remains available for tests and internal callers, but now means inactivity timeout rather than total runtime.

## Activity contract

`runTrackedJob` supplies its runner with an activity callback. Production task and review runners invoke it for each structured progress event before forwarding that event to the existing logger and state updater. The watchdog is armed when the job starts and rearmed on each callback.

The callback is ignored after the watchdog expires or the runner reaches a terminal result. This prevents late events from resurrecting a failed job.

## Inactivity recovery

When inactivity expires, the tracked-job layer invokes an optional bounded cleanup callback. The companion uses the latest persisted `threadId` and `turnId` to call `turn/interrupt` through the shared app-server broker. Cleanup is best effort: inability to interrupt is recorded in the job log but cannot prevent the job from reaching a failed terminal status.

The failure message identifies inactivity, the threshold, and the new environment variable. This distinguishes a stuck turn from a total-runtime limit.

## Result reconciliation

The progress updater checkpoints `Assistant message` and `Review output` bodies only when their phase is `finalizing`. Root assistant commentary uses no finalizing phase, while final answers and review output do. Dead-worker reconciliation can therefore recover genuine terminal output without promoting intermediate commentary.

## Verification

Tests cover:

- a job whose total runtime exceeds the threshold but emits sufficiently frequent progress;
- an actually inactive job, including its cleanup callback and failed status;
- commentary not being checkpointed and final output being checkpointed;
- a background fake-Codex job being interrupted after inactivity;
- the full test, build, and version-validation suites.
