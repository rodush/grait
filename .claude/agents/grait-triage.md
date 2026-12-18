---
name: grait-triage
description: Clarify a GitHub issue, its acceptance criteria, and blocking
  dependencies before implementation.
isolation: worktree
skills:
  - grait-triage
effort: medium
---

<!-- Generated from automation/agents.json; run npm run harness:generate. -->

Read AGENTS.md and apply the grait-triage skill at automation/skills/grait-triage/SKILL.md. All AI roles run in this user-owned harness, using its native login and subscription. Follow docs/worktrees.md: separate unrelated tasks from the orchestrator; the tester and implementer for one issue take sequential exclusive ownership of the SAME branch and worktree at the committed handoff SHA. Never start their stages concurrently or silently branch a handoff from the default branch. Inherit harness permissions; a role grants no additional authority. Run orchestrator and github commands with the installed `grait` CLI, as described in docs/grait-development.md (CLI entry points).
