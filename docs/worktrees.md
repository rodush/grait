# Coordinator and sub-agent worktrees

## Isolation and the TDD pair exception

The coordinator uses its own worktree. Every delegated issue has a worktree separate from the coordinator and unrelated sub-agents. **The tester and implementer assigned to the same issue share that issue worktree and branch**, taking exclusive ownership in sequence. They never write concurrently. Other sub-agents receive separate worktrees. Delegated work inherits its parent issue’s orchestrator claim and does not consume another story slot.

Before delegation, inspect `git status --short` and `git worktree list`. Assign each agent an explicit path, role, base SHA, writable paths, and expected handoff. Reuse the issue worktree when transferring ownership between tester and implementer; do not create a second checkout of their branch. Preserve operator changes and never reset or clean someone else’s checkout.

## Shared issue branch and sequential handoff

Create the issue branch once in the shared pair worktree, normally `agent/issue-N`. The coordinator works from its own checkout and schedules one role at a time.

```sh
git worktree add -b agent/issue-123 ../issue-123 BASE_SHA
```

The tester starts from the accepted base and changes only configured test paths. After committing tests and recording runner-verified Red evidence, the tester relinquishes ownership. The implementer verifies the handoff SHA and clean status in that same worktree, then changes only implementation paths. If tests need revision, the implementer commits its allowed changes and returns ownership to the tester with a concrete reason. Do not copy dirty files between checkouts or let an inactive role edit the shared worktree.

Each handoff records issue, role, shared worktree path, branch, base SHA, resulting commit SHA, changed files, acceptance-criteria digest, validation evidence, and next owner. The coordinator checks scope, ancestry, evidence, and that the branch still matches the recorded head before authorizing the next role. If it advanced unexpectedly, stop and reconcile rather than force-pushing. Neither role may bypass its file boundary to complete the other’s work.

## Record decisions before handoff

The role handing over work records decisions that affect scope, implementation, validation, or the next action before releasing ownership. Summarize relevant decisions from parent chat or conversations between roles in a comment on the linked GitHub issue. Use the PR conversation for decisions about an open PR, and reply in the original thread for an inline finding. If a decision supersedes an earlier one, link to it and explain what changed.

Keep each update concise. Record the decision and its reason, the relevant commit and verification evidence, and any open question or next action. Use the configured publishing identity and share only information appropriate for the repository audience. Respect the TDD boundary when sharing evidence.

The coordinator includes links to the relevant issue comments and PR threads in the next assignment. Before acting, the receiving role reads those links and checks the latest discussion for superseding decisions. If a material decision is missing or unclear, ask the coordinator or maintainer to clarify it before acting on it.

## Native harness execution

All roles run on the user host. Native triage/review may use temporary independent worktrees. Tester and implementer instead use the existing shared issue worktree at its recorded head; a fresh default-branch worktree is not an implementation handoff. `npm run orchestrator -- worktree --issue N` prepares/reuses the branch; `npm run orchestrator -- worker --issue N --role test|implement|fix` launches an official native session there. The orchestrator may delegate natively with the same explicit absolute path and ownership contract.

Set `fork_turns: "none"` when Codex native delegation supports it. For tester, implementer, or fixer sessions in a harness without history controls, use the standalone worker command. The worker receives the accepted issue and criteria, checkout identity, role scope, and public TDD evidence for its role. The command includes short issue text as untrusted data in the prompt. For long issues, the prompt points to a private, digest-verifiable snapshot outside the worktree that the command removes when the session ends.

The worker command requires a clean checkout at the accepted handoff commit. The orchestrator must wait for the old role to release ownership before starting the next because independent processes can still edit the worktree. Harness permissions still apply. Keep one coordinating host per Project; separate hosts have independent locks.

## Cleanup after merge

The coordinator owns cleanup. Keep the shared tester/implementer worktree until the issue PR is merged and both roles have released it. After human merge, verify the PR’s merged state and accepted head, confirm the worktree is clean, and remove task-owned worktrees and obsolete local branches. Squash merges require checking the PR merge result, since Git ancestry alone may not contain the original commits. Never force removal of a dirty worktree; preserve it and report its path for reconciliation.

```sh
git worktree remove ../issue-123
git worktree prune
```
