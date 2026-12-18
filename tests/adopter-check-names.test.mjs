import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  graitRepoUrl,
  targetPin,
  recordPath,
  workflowPath,
  legacyCheck,
  currentCheck,
  writeFileWithParentDirectories,
  commitAllChanges,
  planAdopterInstallation,
  installLegacyCheck,
  assertInstalledCheck,
  createInstalledCliRunner,
  createActivationFixture,
} from "./helpers/adopter-check-names.mjs";
import { runGitCommand } from "./helpers/git.mjs";
import { createScratchDirectory } from "./helpers/files.mjs";

const priorPin = "a1".repeat(20);
const legacyPath = ".github/workflows/ci.yml";
test("fresh init renders the distinct GRAIT configuration check", async (t) => {
  const root = await createScratchDirectory(t);
  runGitCommand(root, "init", "-q");
  const { artifacts } = await planAdopterInstallation(root);
  assertInstalledCheck(artifacts[workflowPath]);
});

test("migration distinguishes the GRAIT check from a retained legacy check", async (t) => {
  const directory = await createScratchDirectory(t);
  const template = join(directory, "template");
  const project = join(directory, "project");
  await mkdir(template);
  runGitCommand(template, "init", "-q");
  const legacyWorkflow = [
    "name: Template CI",
    "on: [push, pull_request]",
    "jobs:",
    "  validate:",
    "    name: " + legacyCheck,
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo template",
    "",
  ].join("\n");
  await writeFileWithParentDirectories(template, legacyPath, legacyWorkflow);
  const legacyRevision = commitAllChanges(template);
  runGitCommand(directory, "clone", "-q", template, project);
  const { artifacts } = await planAdopterInstallation(project);
  await writeFileWithParentDirectories(
    project,
    "workflow.config.json",
    artifacts["workflow.config.json"],
  );
  const customized = legacyWorkflow.replace("echo template", "echo project-owned check");
  await writeFileWithParentDirectories(project, legacyPath, customized);
  commitAllChanges(project);

  const run = await createInstalledCliRunner(directory);
  run(
    project,
    ["migrate", "--yes", "--revision", targetPin, "--legacy-revision", legacyRevision],
    [["url." + template + ".insteadOf", graitRepoUrl]],
  );
  assert.equal(await readFile(join(project, legacyPath), "utf8"), customized);
  assertInstalledCheck(await readFile(join(project, workflowPath), "utf8"));
});

test("upgrade installs the distinct GRAIT check over a previously installed legacy name", async (t) => {
  const directory = await createScratchDirectory(t);
  const project = join(directory, "project");
  await mkdir(project);
  runGitCommand(project, "init", "-q");
  const { artifacts } = await planAdopterInstallation(project, priorPin, "0.0.1");
  for (const [path, content] of Object.entries(installLegacyCheck(artifacts)))
    await writeFileWithParentDirectories(project, path, content);
  commitAllChanges(project);

  const run = await createInstalledCliRunner(directory);
  run(project, ["upgrade", "--yes", "--revision", targetPin]);
  assertInstalledCheck(await readFile(join(project, workflowPath), "utf8"));
  assert.equal(JSON.parse(await readFile(join(project, recordPath), "utf8")).revision, targetPin);
});

test("activation requires the renamed check from GitHub Actions on fresh installations", async (t) => {
  const required = await createActivationFixture(t, false);
  assert.deepEqual(
    required.filter(({ integration_id }) => integration_id === 7),
    [{ context: currentCheck, integration_id: 7 }],
  );
});

test("activation preserves the required check on older installed workflows", async (t) => {
  const required = await createActivationFixture(t, true);
  assert.deepEqual(
    required.filter(({ integration_id }) => integration_id === 7),
    [{ context: legacyCheck, integration_id: 7 }],
  );
});
