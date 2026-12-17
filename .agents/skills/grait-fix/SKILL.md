---
name: grait-fix
description: Address published PR findings within the existing issue claim and bounded local review loop. Use for incremental fixes or orchestrator-authorized redesign.
---

# Address PR findings

Read the exact PR head, its published GitHub reviews, inline comments, open review threads, linked issue, and orchestrator ledger. Use GitHub CLI/API to read the remote conversation; do not depend on a local review JSON file. Follow docs/workflow.md and docs/tdd.md, and run orchestrator and github commands with the installed `grait` CLI, as described in docs/grait-development.md (CLI entry points). Run focused local checks. Use `grait github checks --pr N` for the current remote head and use run links for relevant annotations or failing step excerpts. Verify exclusive worktree ownership and that the loop is enabled, unpaused, and within its lifetime review limit.

Apply focused production corrections while the issue stays Review. For CI recovery, use the configured failed check's run link and the accepted `grait orchestrator next --issue N --pr N --ci` handoff from the issue worktree. A rethink requires the orchestrator to reacquire an In Progress slot before redesign. Follow the same tester → independent Red → implementer → independent Green sequence for testable corrections. Never create, edit, delete, or rename test files. Never read test source, fixtures, or assertion internals; use the public acceptance contract, stable failure IDs, and sanitized public observations. If tests need revision, hand ownership back to the tester with a contract-based reason.

In `rodush/grait` only, when a fix changes the ledger, gates or state transitions, recheck whether an older CLI can safely keep working: raise `graitMinCliVersion` in package.json if not, or explain in the PR why that is safe. See docs/grait-development.md (When to raise the minimum compatible CLI version).

Preserve stable finding IDs and committed validation evidence. After publishing a correction, reply in its existing GitHub thread through the configured writer identity, never with story-branch code, with the fix commit, explanation, and validation evidence. The separate reviewer verifies the fix before its agent thread is marked Resolved; do not self-resolve findings merely because code changed. Keep human objections open for human resolution. Stop on conflicting instructions, recurring code states, or a blocker surviving two fix attempts. Never reset history, dismiss a human objection, force-push, merge, or release. The separate local reviewer evaluates the next exact head and publishes through its own GitHub identity. Fork branches remain the contributor's responsibility.
