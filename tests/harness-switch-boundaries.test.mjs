import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { planInstallation } from "../src/installer.mjs";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  assertProjectUnchanged,
  createInstalledProject,
  gitRevisionOfRunningCli,
  projectMaintainer,
  projectRepository,
} from "./helpers/harness-switch-fixture.mjs";
import {
  extractMarkdownSection,
  findChangelogEntryMentioning,
} from "./helpers/markdown-sections.mjs";

await ensureBuiltCLI();

const otherRevision = "e5".repeat(20);
const firstVersionWithHarnessSwitch = [0, 16, 0];
const installationGuide = new URL("../docs/installation.md", import.meta.url);
const overwriteWarningPattern = /overwrit/i;
const keptFilesPattern =
  /\b(?:keeps?|preserves?|does not (?:delete|remove)|never (?:deletes?|removes?))\b/i;
const manualsReadBeforeInstalling = [new URL("../docs/installation.md", import.meta.url)];
const firstGeneratingSectionHeading = /^## Guided configuration$/m;
const changelogFile = new URL("../docs/changelog.md", import.meta.url);

test("init for another harness points to grait harness switch, and a revision change still points to grait upgrade", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  const reinstall = (overrides) =>
    planInstallation({
      root: project.projectRoot,
      repo: projectRepository,
      verifiedRevision: gitRevisionOfRunningCli,
      version: project.runningVersion,
      harness: "codex",
      maintainers: [projectMaintainer],
      ...overrides,
    });

  await assert.rejects(reinstall({ harness: "claude" }), /grait harness switch/);
  await assert.rejects(reinstall({ verifiedRevision: otherRevision }), (error) => {
    assert.match(error.message, /grait upgrade/);
    assert.doesNotMatch(error.message, /harness/i);
    return true;
  });
  await assert.rejects(reinstall({ version: "0.0.1" }), (error) => {
    assert.match(error.message, /grait upgrade/);
    assert.doesNotMatch(error.message, /harness/i);
    return true;
  });
});

test("grait upgrade keeps its scope and rejects a harness option", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  const before = await project.snapshotProject();

  const help = project.runGrait(["upgrade", "--help"]);
  const refused = project.runGrait(["upgrade", "--harness", "claude", "--yes"]);

  assert.equal(help.status, 0, help.output);
  assert.doesNotMatch(help.output, /harness/i);
  assert.notEqual(refused.status, 0, refused.output);
  await assertProjectUnchanged(project, before, "An upgrade never changes the harness");
});

test("the installation guide explains inspecting and switching the harness and the follow-up steps", async () => {
  const guide = await readFile(installationGuide, "utf8");

  const section = extractMarkdownSection(guide, /switch[^\n]*harness|harness[^\n]*switch/i);

  assert.ok(section, "Add a section about switching the harness to docs/installation.md");
  assert.ok(section.includes("grait harness info"));
  assert.ok(section.includes("grait harness switch"));
  assert.ok(section.includes("--plan"));
  assert.match(section, /commit|pull request|\bPR\b/i);
  assert.ok(section.includes("grait activate"), "State that activation must be rerun");
  assert.match(section, /new[^\n]*session/i);
  assert.match(section, /grait upgrade/, "Say that revision and version changes use upgrade");
  assert.match(section, keptFilesPattern, "Say that the files of other harnesses are kept");
  assert.doesNotMatch(section, /removes the files|removed paths/i, "A switch removes nothing");
  assert.doesNotMatch(section, /supported harnesses/i, "Info shows the active harness only");
});

for (const manual of manualsReadBeforeInstalling)
  test(`${manual.pathname.split("/").at(-1)} warns up front that managed blocks and generated files are overwritten by upgrade and harness switch`, async () => {
    const text = await readFile(manual, "utf8");

    const beforeGeneration = text.split(firstGeneratingSectionHeading)[0];

    assert.match(beforeGeneration, /managed block/i, "Name the managed blocks");
    assert.match(beforeGeneration, /generated files?/i, "Name the generated files");
    assert.match(beforeGeneration, overwriteWarningPattern, "Say that they are overwritten");
    assert.ok(beforeGeneration.includes("grait upgrade"), "Name grait upgrade");
    assert.ok(beforeGeneration.includes("grait harness switch"), "Name grait harness switch");
    assert.match(beforeGeneration, /outside[^\n]*(?:block|managed)/i, "Say where edits are safe");
  });

test("the changelog announces the harness commands in a release newer than 0.15.0", async () => {
  const changelog = await readFile(changelogFile, "utf8");

  const entry = findChangelogEntryMentioning(changelog, "grait harness switch");

  assert.ok(entry, "Add a changelog entry that mentions grait harness switch");
  const [major, minor] = entry.version.split(".").map(Number);
  assert.ok(
    major > firstVersionWithHarnessSwitch[0] || minor >= firstVersionWithHarnessSwitch[1],
    `Release the harness commands in ${firstVersionWithHarnessSwitch.join(".")} or later, not ${entry.version}`,
  );
  assert.ok(entry.body.includes("grait harness info"));
});
