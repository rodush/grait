import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptsDirectory = join(repositoryRoot, "scripts");
const constantsModulePath = "scripts/lib/constants.mjs";
const constantsModuleUrl = new URL(`../${constantsModulePath}`, import.meta.url);

const expectedGroups = {
  WORKFLOW_CONFIG_FILE: "workflow.config.json",
  ENGINES: { CODEX: "codex", CLAUDE: "claude", COPILOT: "copilot" },
  ROLES: { TESTER: "tester", IMPLEMENTER: "implementer", REVIEWER: "reviewer", WRITER: "writer" },
  REPOSITORY_VARIABLES: {
    AUTOMATION_ENABLED: "AUTOMATION_ENABLED",
    RULESET_ENFORCEMENT: "RULESET_ENFORCEMENT",
    PROJECT_ID: "PROJECT_ID",
    PROJECT_SETUP_STATUS: "PROJECT_SETUP_STATUS",
  },
  SETUP_STATE_KEYS: {
    PROJECT_NUMBER: "project-number",
    WRITER_LOGIN: "writer-login",
    REVIEWER_LOGIN: "reviewer-login",
    PROJECT_OWNER: "project-owner",
    RELEASE_APP_ID: "release-app-id",
  },
  STATUS_CHECKS: { AGENT_REVIEW: "Agent review" },
  TDD_STAGES: { GREEN: "green" },
  ORCHESTRATOR_COMMANDS: { RESUME_REVIEW: "resume-review" },
  STATE_MARKER: "<!-- workflow-state:v1 -->",
};

function publicFailure(message, operator, expected, observed) {
  const error = new assert.AssertionError({ message, operator, expected, actual: observed });
  error.publicObservation = { operator, expected, observed };
  return error;
}

async function loadConstantsModule() {
  try {
    return await import(constantsModuleUrl.href);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw publicFailure(
      `${constantsModulePath} must exist`,
      "exists",
      "project-wide constants module",
      "module not found",
    );
  }
}

function assertPublicEqual(observed, expected, message) {
  if (observed !== expected)
    throw publicFailure(message, "strictEqual", expected, observed ?? null);
}

function groupValues(group) {
  return typeof group === "string" ? [group] : Object.values(group);
}

async function listScriptModules(directory = scriptsDirectory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const modules = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) modules.push(...(await listScriptModules(path)));
    else if (entry.name.endsWith(".mjs")) modules.push(path);
  }
  return modules;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function findInlinedLiterals(values) {
  const offenders = [];
  for (const path of await listScriptModules()) {
    const repositoryPath = relative(repositoryRoot, path).replaceAll("\\", "/");
    if (repositoryPath === constantsModulePath) continue;
    const source = stripComments(await readFile(path, "utf8"));
    for (const value of values) {
      const literal = new RegExp(`(["'\`])${escapeRegExp(value)}\\1`, "g");
      const count = source.match(literal)?.length ?? 0;
      if (count) offenders.push({ value, count });
    }
  }
  return offenders;
}

for (const [exportName, expected] of Object.entries(expectedGroups)) {
  const shape = typeof expected === "string" ? "string" : `{ ${Object.keys(expected).join(", ")} }`;

  test(`constants module exports ${exportName} as ${shape} with the shared values`, async () => {
    const constants = await loadConstantsModule();
    if (typeof expected === "string") {
      assertPublicEqual(constants[exportName], expected, `${exportName} value`);
      return;
    }
    const group = constants[exportName];
    assertPublicEqual(typeof group, "object", `${exportName} must be an object`);
    for (const [key, value] of Object.entries(expected))
      assertPublicEqual(group?.[key], value, `${exportName}.${key} value`);
  });

  test(`no scripts module other than the constants module inlines ${exportName} literals`, async () => {
    const offenders = await findInlinedLiterals(groupValues(expected));
    const total = offenders.reduce((sum, offender) => sum + offender.count, 0);
    const values = [...new Set(offenders.map((offender) => offender.value))].join(", ");
    assertPublicEqual(
      total,
      0,
      `inlined ${exportName} literals outside the constants module: ${values}`,
    );
  });
}

test("TDD_ROLES is defined in the constants module and re-exported unchanged by lib/tdd.mjs", async () => {
  const constants = await loadConstantsModule();
  assert.ok(Array.isArray(constants.TDD_ROLES));
  assert.deepEqual(constants.TDD_ROLES, ["tester", "implementer"]);
  const tdd = await import("../scripts/lib/tdd.mjs");
  assertPublicEqual(
    tdd.TDD_ROLES === constants.TDD_ROLES,
    true,
    "lib/tdd.mjs TDD_ROLES is the constants module array",
  );
});

test("STATE_MARKER from lib/ledger.mjs is the constants module value", async () => {
  const constants = await loadConstantsModule();
  const ledger = await import("../scripts/lib/ledger.mjs");
  assertPublicEqual(ledger.STATE_MARKER, constants.STATE_MARKER, "ledger STATE_MARKER");
});

test("DEFAULT_MAX_READY is 5 in the constants module and lib/policy.mjs defaultMaxReady is sourced from it", async () => {
  const constants = await loadConstantsModule();
  assertPublicEqual(constants.DEFAULT_MAX_READY, 5, "DEFAULT_MAX_READY value");
  const policy = await import("../scripts/lib/policy.mjs");
  assertPublicEqual(policy.defaultMaxReady, constants.DEFAULT_MAX_READY, "policy defaultMaxReady");
  const policySource = stripComments(
    await readFile(join(scriptsDirectory, "lib", "policy.mjs"), "utf8"),
  );
  assertPublicEqual(
    /defaultMaxReady\s*=\s*\d/.test(policySource),
    false,
    "lib/policy.mjs declares its own numeric defaultMaxReady",
  );
});
