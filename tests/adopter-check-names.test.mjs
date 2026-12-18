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
  put,
  commit,
  setupPlan,
  installLegacyCheck,
  assertInstalledCheck,
  installedCLI,
  activationFixture,
} from "./helpers/adopter-check-names.mjs";
import { git } from "./helpers/git.mjs";
import { scratchDirectory } from "./helpers/files.mjs";

const priorPin = "a1".repeat(20);
const legacyPath = ".github/workflows/ci.yml";
test("fresh init renders the distinct GRAIT configuration check", async (t) => {
  const root = await scratchDirectory(t);
  git(root, "init", "-q");
  const { artifacts } = await setupPlan(root);
  assertInstalledCheck(artifacts[workflowPath]);
});

test("migration distinguishes the GRAIT check from a retained legacy check", async (t) => {
  const directory = await scratchDirectory(t);
  const template = join(directory, "template");
  const project = join(directory, "project");
  await mkdir(template);
  git(template, "init", "-q");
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
  await put(template, legacyPath, legacyWorkflow);
  const legacyRevision = commit(template);
  git(directory, "clone", "-q", template, project);
  const { artifacts } = await setupPlan(project);
  await put(project, "workflow.config.json", artifacts["workflow.config.json"]);
  const customized = legacyWorkflow.replace("echo template", "echo project-owned check");
  await put(project, legacyPath, customized);
  commit(project);

  const run = await installedCLI(directory);
  run(
    project,
    ["migrate", "--yes", "--revision", targetPin, "--legacy-revision", legacyRevision],
    [["url." + template + ".insteadOf", graitRepoUrl]],
  );
  assert.equal(await readFile(join(project, legacyPath), "utf8"), customized);
  assertInstalledCheck(await readFile(join(project, workflowPath), "utf8"));
});

test("upgrade installs the distinct GRAIT check over a previously installed legacy name", async (t) => {
  const directory = await scratchDirectory(t);
  const project = join(directory, "project");
  await mkdir(project);
  git(project, "init", "-q");
  const { artifacts } = await setupPlan(project, priorPin, "0.0.1");
  for (const [path, content] of Object.entries(installLegacyCheck(artifacts)))
    await put(project, path, content);
  commit(project);

  const run = await installedCLI(directory);
  run(project, ["upgrade", "--yes", "--revision", targetPin]);
  assertInstalledCheck(await readFile(join(project, workflowPath), "utf8"));
  assert.equal(JSON.parse(await readFile(join(project, recordPath), "utf8")).revision, targetPin);
});

test("activation requires the renamed check from GitHub Actions on fresh installations", async (t) => {
  const required = await activationFixture(t, false);
  assert.deepEqual(
    required.filter(({ integration_id }) => integration_id === 7),
    [{ context: currentCheck, integration_id: 7 }],
  );
});

test("activation preserves the required check on older installed workflows", async (t) => {
  const required = await activationFixture(t, true);
  assert.deepEqual(
    required.filter(({ integration_id }) => integration_id === 7),
    [{ context: legacyCheck, integration_id: 7 }],
  );
});
