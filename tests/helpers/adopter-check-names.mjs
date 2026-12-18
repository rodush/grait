import { runGitCommand } from "./git.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { planInstallation } from "../../src/installer.mjs";
import { artifactOwnership } from "../../src/installation-record.mjs";
import { createSetupServiceFixture } from "./setup-fixture.mjs";

const graitCheckoutDirectory = fileURLToPath(new URL("../..", import.meta.url));

const adoptingRepo = "acme/service";

const graitRepo = "rodush/grait";

export const graitRepoUrl = `https://github.com/${graitRepo}.git`;

export const targetPin = "b2".repeat(20);

export const recordPath = ".grait/installation.json";

export const workflowPath = ".github/workflows/grait.yml";

export const legacyCheck = "Template validation";

export const currentCheck = "GRAIT configuration validation";

export async function writeFileWithParentDirectories(root, path, content) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
}

export function commitAllChanges(cwd) {
  runGitCommand(cwd, "add", "--all");
  runGitCommand(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "Fixture",
  );
  return runGitCommand(cwd, "rev-parse", "HEAD");
}

export async function planAdopterInstallation(root, revision = targetPin, version = "0.2.0") {
  return planInstallation({
    root,
    repo: adoptingRepo,
    harness: "codex",
    maintainers: ["operator"],
    verifiedRevision: revision,
    version,
  });
}

export function installLegacyCheck(artifacts) {
  const oldWorkflow = artifacts[workflowPath].replace(/^(    name: ).+$/m, "$1" + legacyCheck);
  assert.equal(parseYaml(oldWorkflow).jobs.validate.name, legacyCheck);
  const oldRecord = JSON.parse(artifacts[recordPath]);
  oldRecord.artifacts[workflowPath] = artifactOwnership(workflowPath, oldWorkflow);
  return { ...artifacts, [workflowPath]: oldWorkflow, [recordPath]: JSON.stringify(oldRecord) };
}

export function assertInstalledCheck(workflow) {
  const definition = parseYaml(workflow);
  assert.equal(definition.name, "GRAIT validation");
  assert.deepEqual(
    Object.values(definition.jobs).map(({ name }) => name),
    [currentCheck],
  );
  assert.match(workflow, new RegExp(targetPin));
}

export async function createInstalledCliRunner(directory) {
  const executable = join(directory, "package/node_modules/grait/dist/cli.mjs");
  await mkdir(dirname(executable), { recursive: true });
  await copyFile(join(graitCheckoutDirectory, "dist/cli.mjs"), executable);
  await writeFileWithParentDirectories(
    directory,
    "package/node_modules/.package-lock.json",
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "node_modules/grait": { resolved: "git+" + graitRepoUrl + "#" + targetPin } },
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

const stagedRules = ["Required delivery gates", "Release tag protections"].map((name, index) => ({
  id: index + 1,
  source: adoptingRepo,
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

export async function createActivationFixture(t, useLegacyWorkflow) {
  const f = await createSetupServiceFixture({
    localApps,
    projectStatuses: { review: "Review" },
    rules: stagedRules,
    variables: Object.entries(bindings).map(([name, value]) => ({ name, value })),
  });
  t.after(() => f.close());
  await rm(join(f.directory, "workflow.config.json"));
  const { artifacts } = await planAdopterInstallation(f.directory);
  if (useLegacyWorkflow) Object.assign(artifacts, installLegacyCheck(artifacts));
  for (const [path, content] of Object.entries(artifacts))
    await writeFileWithParentDirectories(f.directory, path, content);

  // The shared service fixture provides publishing identities, project and rulesets.
  // This activation wrapper also supplies the installed workflow's green CI and an accepted merge.
  const runner = join(f.directory, ".git/check-activation.mjs");
  await writeFile(
    runner,
    [
      "import { activateMain } from " +
        JSON.stringify(new URL("../../scripts/activate.mjs", import.meta.url).href) +
        ";",
      "import { validateInstallation } from " +
        JSON.stringify(new URL("../../src/installation-record.mjs", import.meta.url).href) +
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
