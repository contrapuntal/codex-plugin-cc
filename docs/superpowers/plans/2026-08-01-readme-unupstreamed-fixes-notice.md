# README Unupstreamed Fixes Notice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a prominent README notice explaining that the reliability fixes on `apply-result-fixes` have not been upstreamed yet.

**Architecture:** Insert one GitHub `IMPORTANT` callout directly below the README title. Keep all supporting detail in the existing `RESULT-FIXES.md` document and leave runtime code, tests, and the remainder of the README unchanged.

**Tech Stack:** GitHub-flavored Markdown, Git

## Global Constraints

- Work only in the `apply-result-fixes` sibling worktree; leave `main` untouched.
- Use the exact notice copy approved in `docs/superpowers/specs/2026-08-01-readme-unupstreamed-fixes-notice-design.md`.
- State explicitly that the fixes have not been upstreamed yet.
- Link to `./RESULT-FIXES.md` for applied fixes, verification, and known gaps.
- Do not modify runtime code or tests.
- The three existing cancellations in `tests/detached-worker.test.mjs` are an accepted baseline issue for this documentation-only task.

---

### Task 1: Add the unupstreamed-fixes notice

**Files:**
- Modify: `README.md:1-8`
- Reference: `RESULT-FIXES.md`
- Reference: `docs/superpowers/specs/2026-08-01-readme-unupstreamed-fixes-notice-design.md`

**Interfaces:**
- Consumes: the existing top-level README heading and the relative `RESULT-FIXES.md` path
- Produces: a rendered GitHub `IMPORTANT` callout immediately below the README title

- [ ] **Step 1: Confirm branch and link target**

Run:

```bash
git branch --show-current
test -f RESULT-FIXES.md
sed -n '1,12p' README.md
```

Expected: branch is `apply-result-fixes`, `RESULT-FIXES.md` exists, and the README begins with `# Codex plugin for Claude Code` followed by the existing introduction.

- [ ] **Step 2: Insert the approved callout**

Add this block immediately after `# Codex plugin for Claude Code`:

```markdown
> [!IMPORTANT]
> **These fixes have not been upstreamed yet.** The `apply-result-fixes` branch
> contains an unofficial local patch set addressing reliability issues that can
> prevent Codex jobs from returning results. See
> [RESULT-FIXES.md](./RESULT-FIXES.md) for the applied fixes, verification, and
> known gaps.
```

Leave one blank line before and after the callout. Do not change the existing introduction.

- [ ] **Step 3: Verify placement, copy, link, and scope**

Run:

```bash
sed -n '1,18p' README.md
test -f RESULT-FIXES.md
rg -n "These fixes have not been upstreamed yet|RESULT-FIXES.md" README.md
git diff --check
git diff -- README.md
```

Expected: the callout is directly below the title, both required phrases occur once, the relative link target exists, whitespace checks pass, and the diff changes only the README opening.

- [ ] **Step 4: Commit the documentation change and implementation plan**

Run:

```bash
git add README.md docs/superpowers/plans/2026-08-01-readme-unupstreamed-fixes-notice.md
git commit -m "docs: note unupstreamed reliability fixes"
```

Expected: one documentation commit containing the README notice and this implementation plan; no runtime files or tests are changed.
