import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { planInstallation } from "../src/installer.mjs";
import { artifactOwnership } from "../src/installation-record.mjs";
import { setupFixture } from "./helpers/setup-fixture.mjs";

const source = fileURLToPath(new URL("..", import.meta.url));
const repository = "acme/service";
const upstream = "https://github.com/rodush/grait.git";
const targetPin = "b2".repeat(20);
const priorPin = "a1".repeat(20);
const recordPath = ".grait/installation.json";
const workflowPath = ".github/workflows/grait.yml";
const legacyPath = ".github/workflows/ci.yml";
const legacyCheck = "Template validation";
const currentCheck = "GRAIT configuration validation";

async function put(root, path, content) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
}

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-adopter-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd) {
  git(cwd, "add", "--all");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "Fixture",
  );
  return git(cwd, "rev-parse", "HEAD");
}

async function setupPlan(root, revision = targetPin, version = "0.2.0") {
  return planInstallation({
    root,
    repo: repository,
    harness: "codex",
    maintainers: ["operator"],
    verifiedRevision: revision,
    version,
  });
}

function installLegacyCheck(artifacts) {
  const oldWorkflow = artifacts[workflowPath].replace(/^(    name: ).+$/m, "$1" + legacyCheck);
  assert.equal(parseYaml(oldWorkflow).jobs.validate.name, legacyCheck);
  const oldRecord = JSON.parse(artifacts[recordPath]);
  oldRecord.artifacts[workflowPath] = artifactOwnership(workflowPath, oldWorkflow);
  return { ...artifacts, [workflowPath]: oldWorkflow, [recordPath]: JSON.stringify(oldRecord) };
}

function assertInstalledCheck(workflow) {
  const definition = parseYaml(workflow);
  assert.equal(definition.name, "GRAIT validation");
  assert.deepEqual(
    Object.values(definition.jobs).map(({ name }) => name),
    [currentCheck],
  );
  assert.match(workflow, new RegExp(targetPin));
}

async function installedCLI(directory) {
  const executable = join(directory, "package/node_modules/grait/dist/cli.mjs");
  await mkdir(dirname(executable), { recursive: true });
  await copyFile(join(source, "dist/cli.mjs"), executable);
  await put(
    directory,
    "package/node_modules/.package-lock.json",
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "node_modules/grait": { resolved: "git+" + upstream + "#" + targetPin } },
    }),
  );
  return (cwd, args, gitConfig = []) => {
    const env = {
      PATH: process.env.PATH,
      HOME: directory,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: String(gitConfig.length),
    };
    for (const [index, [key, value]] of gitConfig.entries()) {
      env["GIT_CONFIG_KEY_" + index] = key;
      env["GIT_CONFIG_VALUE_" + index] = value;
    }
    const result = spawnSync(process.execPath, [executable, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
  };
}

test("fresh init renders the distinct GRAIT configuration check", async (t) => {
  const root = await scratch(t);
  git(root, "init", "-q");
  const { artifacts } = await setupPlan(root);
  assertInstalledCheck(artifacts[workflowPath]);
});

test("migration distinguishes the GRAIT check from a retained legacy check", async (t) => {
  const directory = await scratch(t);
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
    [["url." + template + ".insteadOf", upstream]],
  );
  assert.equal(await readFile(join(project, legacyPath), "utf8"), customized);
  assertInstalledCheck(await readFile(join(project, workflowPath), "utf8"));
});

test("upgrade installs the distinct GRAIT check over a previously installed legacy name", async (t) => {
  const directory = await scratch(t);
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

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const localApps = Object.fromEntries(
  ["writer", "reviewer"].map((role, index) => [
    role,
    {
      name: "grait-" + role,
      slug: "grait-" + role,
      id: (index + 1) * 100,
      botUserId: index ? 20001 : 10001,
      clientId: "Iv1." + role,
      pem: privateKey.export({ type: "pkcs8", format: "pem" }),
      phase: "installed",
      installed: true,
    },
  ]),
);

const stagedRules = [
  "Required delivery gates",
  "Release tag creation",
  "Immutable release tags",
].map((name, index) => ({
  id: index + 1,
  source: repository,
  name,
  enforcement: index ? "active" : "disabled",
}));
const bindings = {
  AUTOMATION_ENABLED: "false",
  PROJECT_ID: "project-node",
  AUTOMATION_APP_ID: "100",
  AUTOMATION_BOT_USER_ID: "10001",
  REVIEW_APP_ID: "200",
  REVIEW_BOT_USER_ID: "20001",
};

async function activationFixture(t, useLegacyWorkflow) {
  const f = await setupFixture({
    localApps,
    projectStatuses: { review: "Review" },
    rules: stagedRules,
    variables: Object.entries(bindings).map(([name, value]) => ({ name, value })),
  });
  t.after(() => f.close());
  await rm(join(f.directory, "workflow.config.json"));
  const { artifacts } = await setupPlan(f.directory);
  if (useLegacyWorkflow) Object.assign(artifacts, installLegacyCheck(artifacts));
  for (const [path, content] of Object.entries(artifacts)) await put(f.directory, path, content);

  // The shared service fixture provides publishing identities, project and rulesets.
  // This activation wrapper also supplies the installed workflow's green CI and an accepted merge.
  const runner = join(f.directory, ".git/check-activation.mjs");
  await writeFile(
    runner,
    [
      "import { activateMain } from " +
        JSON.stringify(new URL("../scripts/activate.mjs", import.meta.url).href) +
        ";",
      "import { validateInstallation } from " +
        JSON.stringify(new URL("../src/installation-record.mjs", import.meta.url).href) +
        ";",
      "const request = globalThis.fetch;",
      "globalThis.fetch = (url, options) => {",
      "  const pathname = new URL(url).pathname;",
      '  if (pathname === "/repos/acme/service/actions/workflows/grait.yml/runs")',
      '    return Response.json({ workflow_runs: [{ head_sha: "a".repeat(40), conclusion: "success" }] });',
      "  return request(url, options);",
      "};",
      "process.exitCode = await activateMain([], {",
      "  readInstalled: validateInstallation,",
      "  verifyMerge: async ({ head }) => head.sha,",
      '  workflow: "grait.yml",',
      "});",
    ].join("\n"),
  );
  const result = await f.run(relative(join(f.directory, "scripts"), runner));
  assert.equal(result.status, 0, result.output);
  const { calls } = await f.state();
  const delivery = calls.find(
    ({ method, body }) => method === "PUT" && body.name === "Required delivery gates",
  );
  assert.equal(delivery?.body.enforcement, "active");
  return delivery.body.rules.find(({ type }) => type === "required_status_checks").parameters
    .required_status_checks;
}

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
