# Changelog

Changes that affect you when you install or upgrade [`@rodush/grait`](https://www.npmjs.com/package/@rodush/grait), and any action to take, newest version first. Versions published before this changelog was introduced are not listed.

## 0.16.2

[@rodush/grait 0.16.2 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.16.2)

- The commands printed by a stale-CLI refusal or warning to build and install `main` without a registry now stop before building when the checkout has uncommitted or untracked changes, and chain every step so a failure never reaches the global install.
  - Action: Run the printed commands from a clean checkout of `main`.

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
