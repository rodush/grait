# Changelog

Changes that affect you when you install or upgrade [`@rodush/grait`](https://www.npmjs.com/package/@rodush/grait), and any action to take, newest version first. Versions published before this changelog was introduced are not listed.

## 0.15.0

[@rodush/grait 0.15.0 on npm](https://www.npmjs.com/package/@rodush/grait/v/0.15.0)

- New `grait github reply --pr N --comment ID --body-file PATH` posts a reply in an existing PR review thread as the writer App. `grait orchestrator reply` takes the same flags and posts as the reviewer App. Both require an open PR for claimed, unpaused work.
- GRAIT policy and skills now tell agents to reply in review threads with fix or verification evidence and leave resolving threads to the human operator. The reviewer no longer marks verified threads as Resolved.
  - Action: Upgrade managed files to receive the new instructions, and resolve addressed review threads yourself before merging.
