# Resume Dead-PID Reconciliation Design

## Problem

`task --resume-last` reads tracked jobs and rejects the resume when it sees a
queued or running task from the current Claude session. If that task's worker
PID has already exited, the persisted state remains active until a status or
result command reconciles it. The resume therefore reports that the dead task
is still running even though it is safe to continue its Codex thread.

## Scope

- Reconcile dead tracked workers while resolving `--resume-last`.
- Preserve current Claude-session isolation.
- Preserve existing captured-result recovery: a dead worker with a captured
  answer becomes completed; another dead worker becomes failed.
- Release the change as `1.0.6-fixes.2`.
- Install the release locally and sync the source tree to Mac Studio without
  installing the Mac Studio plugin.

No broker scheduling, task concurrency, or cross-session visibility behavior
will change.

## Design

Export the existing single-job dead-PID reconciliation helper from
`lib/job-control.mjs`. The status, result, and resume paths will share this
helper rather than duplicate PID checks or trigger status rendering for side
effects.

When resolving the latest tracked task thread, the companion will:

1. Load tracked jobs and exclude the worker job performing the resume.
2. Filter jobs to the current Claude session using the existing rule.
3. Reconcile each visible active job with the shared helper.
4. Re-sort jobs because reconciliation updates terminal timestamps.
5. Reject only if a genuinely live task remains active.
6. Resume the newest resumable task thread using the existing selection logic.

Missing or unreadable job files retain their current state. Reconciliation
errors remain non-fatal, matching status behavior.

## Testing

Add an integration regression test that seeds a current-session running task
with a dead PID and a valid Codex thread ID. Before the production change,
`task --resume-last` must fail with the existing "still running" error. After
the change, it must reconcile the job, resume that thread successfully, and
persist the task as terminal.

Run the focused regression test, the complete Node test suite, version metadata
checks, and plugin validation.

## Release and Deployment

Update all repository version metadata to `1.0.6-fixes.2` using the existing
version tooling. Commit the tested implementation. Install the plugin into the
local Claude Code cache and verify the active version. Rsync the clean source
tree to `/Volumes/MacExternalStorage/proj/codex-plugin-cc-applyfixes` on
Mac Studio, excluding `.git`, `node_modules`, and `.DS_Store`; verify with a
checksum dry run and remote version/plugin validation. Do not modify Mac
Studio's installed Claude plugin cache or installation record.
