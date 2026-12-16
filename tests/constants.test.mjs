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
  HARNESS: { CODEX: "codex", CLAUDE: "claude", COPILOT: "copilot" },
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
  SOURCE_REPOSITORY: "rodush/grait",
  SOURCE_DEFAULT_BRANCH: "main",
  PACKAGE_NAME: "@rodush/grait",
  INSTALLATION_FILE: ".grait/installation.json",
  GITHUB_URL: "https://github.com",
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

async function readScriptModules() {
  const modules = [];
  for (const path of await listScriptModules()) {
    const repositoryPath = relative(repositoryRoot, path).replaceAll("\\", "/");
    if (repositoryPath === constantsModulePath) continue;
    modules.push({ repositoryPath, source: stripComments(await readFile(path, "utf8")) });
  }
  return modules;
}

async function readScriptModule(repositoryPath) {
  return stripComments(await readFile(join(repositoryRoot, repositoryPath), "utf8"));
}

async function countSubstringOutsideConstants(pattern) {
  let total = 0;
  const modules = new Set();
  for (const { repositoryPath, source } of await readScriptModules()) {
    const count = source.match(pattern)?.length ?? 0;
    if (count) modules.add(repositoryPath);
    total += count;
  }
  return { total, modules: [...modules].join(", ") };
}

function countStandaloneLiteral(source, value) {
  return source.match(new RegExp(`(["'\`])${escapeRegExp(value)}\\1`, "g"))?.length ?? 0;
}

test("constants module exports SUPPORTED_HARNESSES in canonical order and no engine or AI harness names", async () => {
  const constants = await loadConstantsModule();
  assertPublicEqual(
    Array.isArray(constants.SUPPORTED_HARNESSES),
    true,
    "SUPPORTED_HARNESSES is an array",
  );
  assertPublicEqual(
    constants.SUPPORTED_HARNESSES.join(","),
    "codex,claude,copilot",
    "SUPPORTED_HARNESSES order",
  );
  for (const retiredName of [
    "ENGINES",
    "SUPPORTED_ENGINES",
    "AI_HARNESS",
    "SUPPORTED_AI_HARNESSES",
  ])
    assertPublicEqual(
      retiredName in constants,
      false,
      `constants module still exports ${retiredName}`,
    );
});

test("constants module exports the git credential helper arguments and no other scripts module inlines them", async () => {
  const constants = await loadConstantsModule();
  assert.deepEqual(constants.NO_CREDENTIAL_HELPERS, ["-c", "credential.helper="]);
  assert.deepEqual(constants.TOKEN_CREDENTIAL_HELPER, [
    "-c",
    "credential.helper=!gh auth git-credential",
  ]);
  const { total, modules } = await countSubstringOutsideConstants(/credential\.helper=/g);
  assertPublicEqual(
    total,
    0,
    `credential helper literals outside the constants module: ${modules}`,
  );
});

test("no scripts module other than the constants module inlines the GitHub web URL", async () => {
  const { total, modules } = await countSubstringOutsideConstants(/https:\/\/github\.com/g);
  assertPublicEqual(total, 0, `GitHub web URL literals outside the constants module: ${modules}`);
});

test("no scripts module other than the constants module names a repository variable in a literal or REST path", async () => {
  const constants = await loadConstantsModule();
  const names = Object.values(constants.REPOSITORY_VARIABLES ?? {});
  for (const name of Object.values(expectedGroups.REPOSITORY_VARIABLES))
    assertPublicEqual(names.includes(name), true, `REPOSITORY_VARIABLES includes ${name}`);
  let total = 0;
  const offenders = new Set();
  for (const { repositoryPath, source } of await readScriptModules()) {
    for (const name of names) {
      const path = new RegExp(`/variables/${escapeRegExp(name)}(?![A-Za-z0-9_])`, "g");
      const count = (source.match(path)?.length ?? 0) + countStandaloneLiteral(source, name);
      if (count) offenders.add(`${repositoryPath}:${name}`);
      total += count;
    }
  }
  assertPublicEqual(
    total,
    0,
    `repository variable names outside the constants module: ${[...offenders].join(", ")}`,
  );
});

test("DEFAULT_MAX_CONCURRENT_WORKERS is 5 and setup and policy use no numeric worker literal", async () => {
  const constants = await loadConstantsModule();
  assertPublicEqual(
    constants.DEFAULT_MAX_CONCURRENT_WORKERS,
    5,
    "DEFAULT_MAX_CONCURRENT_WORKERS value",
  );
  const workerLiteral = /maxConcurrentWorkers\s*(?:\|\|=?|\?\?=?|[<>]=?|===?)\s*(?![01]\b)\d/g;
  for (const module of ["scripts/setup.mjs", "scripts/lib/policy.mjs"]) {
    const count = (await readScriptModule(module)).match(workerLiteral)?.length ?? 0;
    assertPublicEqual(count, 0, `${module} numeric maxConcurrentWorkers literals`);
  }
});

const moduleLocalRepeats = [
  { module: "scripts/orchestrator.mjs", value: "review" },
  { module: "scripts/orchestrator.mjs", value: "next" },
  { module: "scripts/activate.mjs", value: "pending" },
];

for (const { module, value } of moduleLocalRepeats) {
  test(`${module} defines the "${value}" literal at most once`, async () => {
    const count = countStandaloneLiteral(await readScriptModule(module), value);
    assertPublicEqual(count <= 1, true, `${module} "${value}" literal count ${count}`);
  });
}

/**
 * Lists the parseArgs option keys that are written as identifiers or string literals.
 * @param {string} source Comment-stripped module source.
 * @returns {string[]} Literal option keys.
 */
function literalParseArgsOptionKeys(source) {
  const keys = [];
  for (const call of source.matchAll(/parseArgs\(\{/g)) {
    const optionsStart = source.indexOf("options:", call.index);
    const open = source.indexOf("{", optionsStart);
    let depth = 0;
    let expectKey = false;
    for (let index = open; index < source.length; index++) {
      const character = source[index];
      if (character === "{" || character === "[" || character === "(") {
        depth++;
        if (depth === 1) expectKey = true;
        else if (depth === 2 && expectKey && character === "[") expectKey = false;
        continue;
      }
      if (character === "}" || character === "]" || character === ")") {
        depth--;
        if (depth === 0) break;
        continue;
      }
      if (depth !== 1) continue;
      if (character === ",") expectKey = true;
      else if (expectKey && !/\s/.test(character)) {
        expectKey = false;
        if (source.startsWith("...", index)) continue;
        const key = /^(?:"[^"]*"|'[^']*'|[A-Za-z_$][\w$]*)(?=\s*:)/.exec(source.slice(index));
        if (key) keys.push(key[0]);
      }
    }
  }
  return keys;
}

for (const module of ["scripts/bootstrap.mjs", "scripts/setup.mjs"]) {
  test(`${module} names every parseArgs option through a constant`, async () => {
    const keys = literalParseArgsOptionKeys(await readScriptModule(module));
    assertPublicEqual(
      keys.length,
      0,
      `${module} literal parseArgs option keys: ${keys.join(", ")}`,
    );
  });
}

const commandGroups = {
  ORCHESTRATOR_COMMANDS: {
    module: "scripts/orchestrator.mjs",
    commands: {
      START: "start",
      READY: "ready",
      RESCOPE: "rescope",
      CLAIM: "claim",
      WORKTREE: "worktree",
      WORKER: "worker",
      VERIFY: "verify",
      HANDOFF: "handoff",
      NEXT: "next",
      READY_PR: "ready-pr",
      RESUME_REVIEW: "resume-review",
      REVIEW: "review",
      SYNC: "sync",
      STATUS: "status",
    },
  },
  GITHUB_COMMANDS: {
    module: "scripts/github.mjs",
    commands: { PUSH: "push", PR: "pr", CHECKS: "checks" },
  },
};

/**
 * Blanks the argument arrays passed to `command("git", [...])`, whose tokens are Git
 * subcommands rather than CLI task names.
 * @param {string} source Comment-stripped module source.
 * @returns {string} Source without Git argument arrays.
 */
function withoutGitArguments(source) {
  let result = source;
  for (const call of source.matchAll(/command\(\s*(["'`])git\1\s*,\s*\[/g)) {
    const open = call.index + call[0].length - 1;
    let depth = 0;
    let close = open;
    for (; close < source.length; close++) {
      if (source[close] === "[") depth++;
      else if (source[close] === "]" && --depth === 0) break;
    }
    result = result.slice(0, open) + " ".repeat(close - open + 1) + result.slice(close + 1);
  }
  return result;
}

for (const [groupName, { module, commands }] of Object.entries(commandGroups)) {
  test(`constants module exports ${groupName} with every ${module} task name`, async () => {
    const constants = await loadConstantsModule();
    const group = constants[groupName];
    assertPublicEqual(typeof group, "object", `${groupName} must be an object`);
    for (const [key, value] of Object.entries(commands))
      assertPublicEqual(group?.[key], value, `${groupName}.${key} value`);
  });

  test(`${module} names every task through ${groupName} instead of a string literal`, async () => {
    const source = withoutGitArguments(await readScriptModule(module));
    const offenders = Object.values(commands).filter((value) =>
      countStandaloneLiteral(source, value),
    );
    assertPublicEqual(offenders.length, 0, `${module} task name literals: ${offenders.join(", ")}`);
  });
}

for (const module of ["scripts/orchestrator.mjs", "scripts/github.mjs"]) {
  test(`${module} names every parseArgs option through a constant`, async () => {
    const keys = literalParseArgsOptionKeys(await readScriptModule(module));
    assertPublicEqual(
      keys.length,
      0,
      `${module} literal parseArgs option keys: ${keys.join(", ")}`,
    );
  });
}
