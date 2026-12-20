# Changelog

Changes that affect you when you install or upgrade [`@rodush/grait`](https://www.npmjs.com/package/@rodush/grait), and any action to take, newest version first. Versions published before this changelog was introduced are not listed.

## 0.18.1

[@rodush/grait 0.18.1 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.18.1)

- The commands printed by a stale-CLI refusal or warning to build and install `main` without a registry now stop before building when the checkout has uncommitted or untracked changes, and chain every step so a failure never reaches the global install.
  - Action: Run the printed commands from a clean checkout of `main`.

## 0.18.0

[@rodush/grait 0.18.0 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.18.0)

- The operator `behavior-preserving:` declaration is removed; no human takes part in the TDD loop. A tester-owned correction cycle (cycle 2 or later) that adds no test ID closes with `verify --phase green` alone. Its Green reruns the earlier accepted Red and must pass every test ID recorded as failing at Red. When the fix needs production changes, the tester hands the cycle to the implementer with `grait orchestrator handoff --issue N --reason TEXT` without a Red, and the implementer closes it with Green under the accepted Red IDs; a tester handoff that adds a test ID is refused and names Red. A cycle that adds or renames a test needs a Red, and the refusal says so. A `behavior-preserving:` comment has no effect; ledgers that recorded a declaration still load and recover review.
- All tests green on the head means done; Red is needed only for new tests. An implementer edit to existing accepted tests or fixtures no longer blocks Green, a handoff, or `resume-review` when every accepted test, including every Red ID, passes; the decision uses the net change, and an accepted test left failing is refused with its ID. A correction cycle that edits existing tests without adding a test ID closes with Green alone. A new test file or test ID still needs a Red; Green refuses a missing Red ID; protected paths stay refused.
- After a merge from the default branch, the merged head needs only Green, CI, and re-review, with no new Red. Resolving a test-path conflict is part of the merge, and the resolution and edits after the merge count like other edits to existing tests, so a test ID neither side had needs a Red. Green and `resume-review` also run the tests the merge brought in; a failing one refuses `resume-review`, names the test ID, and prints a runnable `grait orchestrator next --issue N --pr N --ci`, which starts a correction cycle on that head without Green recorded there. A new PR-specific test path still needs a fresh tester handoff.
  - Action: None. A `behavior-preserving:` comment is no longer needed. Upgrade managed files to receive the updated `grait-orchestrator` and `grait-test` skills and TDD docs.

## 0.17.1

[@rodush/grait 0.17.1 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.17.1)

- Adding or removing a blocker closed as completed no longer invalidates a story's triage, so `claim`, `resume-review`, and later stages proceed; a new or reopened incomplete blocker still stops the story. No action is needed.

## 0.17.0

[@rodush/grait 0.17.0 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.17.0)

- `grait orchestrator verify --phase red` no longer needs `--expected`. It records the assertion failures it observes and hands off; import, syntax, and other infrastructure errors and tests that do not fail are rejected with the cause. `--expected FILE` still works and must match the observed set. Ledgers with a recorded expected list keep working.
- Tests that a merge from the default branch brings into the issue branch no longer block Green; a direct implementer edit to an accepted test still does.
- A correction cycle (cycle 2 or later) that an operator declares with a ticket comment `behavior-preserving: <reason>` closes with `verify --phase green` alone; the ledger records the declaration.
- A declared behavior-preserving cycle's Green must still execute and pass every test recorded as failing at Red; a renamed or dropped test is rejected with its ID, including after `next`, which now carries used declarations and the Red IDs into the new cycle. A declaration may close a cycle started by `next` after a review, but a used declaration cannot close a later cycle; a declared cycle uses the merge-aware changed-path check, and merge edits beyond Git's clean replay count against the implementer on any path. The declared cycle keeps the accepted Red head so `resume-review` still works after a push. A tester-owned Red after a history rewrite of a branch the central repository does not have is accepted without editing the ledger and needs a fresh Red, which also drops the earlier accepted Red; any central branch of the same name counts as published and still requires the old head as an ancestor. Nothing about publication is stored in the ledger.
  - Action: Upgrade managed files to receive the updated `grait-test` and `grait-implement` skills and TDD docs. No configuration change is needed.

## 0.16.1

[@rodush/grait 0.16.1 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.16.1)

- Generated Claude role definitions now list the role's own skill in `skills` frontmatter, so Claude preloads it into the role. Codex and Copilot definitions are unchanged.
  - Action: Upgrade managed files to receive the updated `.claude/agents` definitions.

## 0.16.0

[@rodush/grait 0.16.0 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.16.0)

- New `grait harness info` prints the active harness, its CLI readiness, resolved role profiles, and managed paths without writing anything.
- New `grait harness switch codex|claude|copilot` makes another native harness the active one in one recoverable transaction. Nothing is deleted: other harnesses' files, `roleProfiles`, and `tdd.profiles` stay, missing target files are generated as `grait init --harness` would, and the target's managed blocks and generated files are regenerated; text outside the managed blocks of the shared files is kept, and skill and role files are regenerated in full. It accepts `--plan`, `--show-diff`, and `--yes` as `grait upgrade` does. `grait init --harness` on an installed repository now points to it. It needs no network access and is refused only while a live worker or reviewer session holds a reservation; stories In Progress or Review do not block it.
  - Content inside managed blocks and the generated `grait-*` skill and role files is overwritten by `grait upgrade` and `grait harness switch`. Only text outside the managed blocks of `CLAUDE.md`, `.github/copilot-instructions.md`, and `.codex/config.toml` is kept.
  - Action: After merging the switch PR and passing default-branch validation, rerun `grait activate` and start a new session in the new harness.

## 0.15.0

[@rodush/grait 0.15.0 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.15.0)

- New `grait github reply --pr N --comment ID --body-file PATH` posts a reply in an existing PR review thread as the writer App. `grait orchestrator reply` takes the same flags and posts as the reviewer App. Both require an open PR for claimed, unpaused work.
- GRAIT policy and skills now tell agents to reply in review threads with fix or verification evidence and leave resolving threads to the human operator. The reviewer no longer marks verified threads as Resolved.
  - Action: Upgrade managed files to receive the new instructions, and resolve addressed review threads yourself before merging.
