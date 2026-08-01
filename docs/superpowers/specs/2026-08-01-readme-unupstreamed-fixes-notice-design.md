# README Unupstreamed Fixes Notice Design

## Context

The `apply-result-fixes` branch carries an unofficial patch set for reliability
problems that can prevent Codex jobs from returning results. The branch README
currently looks like the upstream README and does not disclose that the fixes
have not been upstreamed.

## Design

Add a GitHub `IMPORTANT` callout immediately after the README title. The notice
will identify the branch as an unofficial local patch set, state that the fixes
have not been upstreamed yet, summarize their purpose, and link to
`RESULT-FIXES.md` for details.

Use this exact copy:

> [!IMPORTANT]
> **These fixes have not been upstreamed yet.** The `apply-result-fixes` branch
> contains an unofficial local patch set addressing reliability issues that can
> prevent Codex jobs from returning results. See
> [RESULT-FIXES.md](./RESULT-FIXES.md) for the applied fixes, verification, and
> known gaps.

No other README content, runtime code, or tests will change.

## Verification

- Confirm the callout appears directly below the README title.
- Confirm `RESULT-FIXES.md` exists at the linked relative path.
- Run Markdown whitespace checks through `git diff --check`.
- Treat the three existing cancellations in `tests/detached-worker.test.mjs` as
  a known baseline issue; this documentation-only change does not alter them.
