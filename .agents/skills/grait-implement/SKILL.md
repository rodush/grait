---
name: grait-implement
description: Implement an orchestrator-claimed GitHub issue in its assigned local worktree and prepare an issue-linked PR after tester handoff.
---

# Implement a claimed issue

Read AGENTS.md, docs/coding-guidelines.md, docs/workflow.md, and docs/tdd.md. Verify the orchestrator's accepted claim, exact committed handoff SHA, and exclusive ownership of the assigned issue worktree. A delegated subtask inherits its parent claim; it never acquires another story slot. Do not move Project Status manually.

Use the assignment as your starting context in a fresh session. Read the relevant sections and production paths with targeted searches and bounded excerpts. Apply both repository policy and the inherited worktree permissions. Use direct patches for ordinary edits and scripts for repeatable bulk transformations.

Implement the acceptance criteria within allowed production paths. Tester and implementer share the SAME issue worktree and branch sequentially; never branch from default during handoff or write concurrently. Return committed changes, changed paths, and actual validation evidence. Publish only through the configured writer identity. Humans merge and release.

## Older CLI compatibility

In `rodush/grait` only, choose the SemVer bump as usual and, separately, raise `graitMinCliVersion` in package.json when an older CLI cannot safely keep working after the change. Start from the answer recorded by triage and check it against your diff. State the answer in the PR; for a ledger, gate or state-transition change that keeps the minimum, explain why that is safe. See docs/grait-development.md (When to raise the minimum compatible CLI version).

## Completion and publication

Complete the accepted scope, relevant documentation, and required validation before handing off delivery. Publish a normal PR by default through the writer identity after independent Green for the exact head or an accepted reasoned triage TDD exemption. Use `--draft` only when the user explicitly requests work in progress or early feedback; a draft does not replace completing the task. After completing a requested draft and its validation, have the orchestrator promote it with `grait orchestrator ready-pr --pr N`. Report any blocker that prevents completion rather than silently publishing unfinished work. Humans approve and merge; agents never merge or release.

## TDD boundary

Never create, edit, delete, or rename test files. Never read test source, fixtures, assertion implementations, or test internals to reverse-engineer a passing solution. Do not hardcode test identities or fixture inputs. Work from the acceptance contract, public interfaces, stable failing test IDs, and sanitized public observations. Inspect production-only diffs rather than full tester commits or full PR diffs containing tests.

Start testable implementation only after independently verified Red. Run focused tests and checks for the accepted issue. Independent focused Green is required before publication, and GitHub Actions runs full validation. If tests need revision, commit your production changes and return ownership to the tester with the acceptance criterion, expected behavior, observed behavior, and requested correction. Do not repair tests yourself. Unresolved disagreement returns to triage or a human; never weaken checks to proceed.
