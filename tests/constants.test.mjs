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

const sourceDirectory = join(repositoryRoot, "src");

/**
 * Reads every comment-stripped tooling module under `scripts/` and `src/`, separating the
 * constants module from the others.
 * @returns {Promise<{constants: string, others: {repositoryPath: string, source: string}[]}>}
 */
async function readToolingModules() {
  const paths = [...(await listScriptModules()), ...(await listScriptModules(sourceDirectory))];
  let constants = "";
  const others = [];
  for (const path of paths) {
    const repositoryPath = relative(repositoryRoot, path).replaceAll("\\", "/");
    const source = stripComments(await readFile(path, "utf8"));
    if (repositoryPath === constantsModulePath) constants = source;
    else others.push({ repositoryPath, source });
  }
  return { constants, others };
}

/**
 * Blanks argument arrays passed to the Git and GitHub CLIs, whose tokens are external command
 * syntax rather than GRAIT names.
 * @param {string} source Comment-stripped module source.
 * @returns {string} Source without Git and GitHub CLI argument arrays.
 */
function withoutExternalCommandArguments(source) {
  let result = source;
  const calls = /(?:(["'`])(?:git|gh)\1\s*,\s*|\bgit\(\s*)\[/g;
  for (const call of source.matchAll(calls)) {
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

function countSubstring(source, value) {
  return source.split(value).length - 1;
}

function countTemplateToken(source, value) {
  const token = new RegExp(`(?<![\\w-])${escapeRegExp(value)}(?![\\w-])`, "g");
  let count = 0;
  for (const [template] of source.matchAll(/`(?:[^`\\]|\\.)*`/g))
    count += template.match(token)?.length ?? 0;
  return count;
}

const literalCounters = {
  standalone: countStandaloneLiteral,
  substring: countSubstring,
  flag: (source, value) =>
    countStandaloneLiteral(source, value) + countTemplateToken(source, value),
};

/**
 * Reports values the constants module does not define exactly once, or that another tooling
 * module repeats.
 * @param {string[]} values Shared static values.
 * @param {keyof literalCounters} kind How an occurrence is recognized.
 * @returns {Promise<string>} Comma-separated problems, empty when the values are defined once.
 */
async function singleDefinitionProblems(values, kind) {
  const count = literalCounters[kind];
  const { constants, others } = await readToolingModules();
  const problems = [];
  for (const value of values) {
    const defined = count(constants, value);
    if (defined !== 1) problems.push(`${value} defined ${defined}x in constants`);
    for (const { repositoryPath, source } of others)
      if (count(source, value)) problems.push(`${value} in ${repositoryPath}`);
  }
  return problems.join(", ");
}

async function assertSingleDefinition(values, kind, label) {
  assertPublicEqual(await singleDefinitionProblems(values, kind), "", `${label} not defined once`);
}

async function literalsInModules(modules, values, prepare = (source) => source) {
  const offenders = [];
  for (const module of modules) {
    const source = prepare(await readScriptModule(module));
    for (const value of values)
      if (countStandaloneLiteral(source, value)) offenders.push(`${module}:${value}`);
  }
  return offenders.join(", ");
}

function exportedValues(constants) {
  return Object.values(constants).flatMap((value) =>
    value && typeof value === "object" ? [value, ...Object.values(value)] : [value],
  );
}

const optionParsingModules = [
  "scripts/setup.mjs",
  "scripts/bootstrap.mjs",
  "scripts/activate.mjs",
  "scripts/orchestrator.mjs",
  "scripts/github.mjs",
  "scripts/pack-package.mjs",
  "scripts/publish-package.mjs",
  "scripts/validate-local.mjs",
  "src/installation-cli.mjs",
  "src/upgrade.mjs",
  "src/migration.mjs",
  "src/installation-revision.mjs",
];

const sharedOptionKeys = [
  "revision",
  "help",
  "show-diff",
  "plan",
  "yes",
  "no-browser",
  "harness",
  "writer-key",
  "reviewer-key",
  "repo",
  "maintainers",
  "acknowledge-unenforced-rules",
  "project-owner",
  "project-number",
];

test("CLI modules declare every parseArgs option key through a computed constant", async () => {
  const literalKey = /(?:^|[{,(])\s*(?:"[^"\n]*"|'[^'\n]*'|[A-Za-z_$][\w$]*)\s*:\s*\{\s*type\s*:/gm;
  const offenders = [];
  for (const module of optionParsingModules) {
    const count = (await readScriptModule(module)).match(literalKey)?.length ?? 0;
    if (count) offenders.push(`${module}:${count}`);
  }
  assertPublicEqual(offenders.join(", "), "", "modules with literal option keys");
});

test("CLI modules read parsed option values only through computed constants", async () => {
  const literalRead = /(?<![.\w$])values\s*(?:\??\.\s*[A-Za-z_$]|\[\s*["'`])/g;
  const offenders = [];
  for (const module of optionParsingModules) {
    const source = await readScriptModule(module);
    let count = source.match(literalRead)?.length ?? 0;
    for (const [, pattern] of source.matchAll(/\{([^{}]*)\}\s*=\s*values\b/g))
      count += pattern
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part && !part.startsWith("[") && !part.startsWith("...")).length;
    if (count) offenders.push(`${module}:${count}`);
  }
  assertPublicEqual(offenders.join(", "), "", "modules with literal option reads");
});

test("constants module defines every shared CLI option key exactly once as an exported value", async () => {
  const constants = await loadConstantsModule();
  const exported = exportedValues(constants);
  const { constants: source } = await readToolingModules();
  const problems = sharedOptionKeys.filter(
    (key) => countStandaloneLiteral(source, key) !== 1 || !exported.includes(key),
  );
  assertPublicEqual(problems.join(", "), "", "shared option keys not defined once");
});

test("CLI modules contain no shared option key literal", async () => {
  const offenders = await literalsInModules(
    optionParsingModules,
    sharedOptionKeys,
    withoutExternalCommandArguments,
  );
  assertPublicEqual(offenders, "", "shared option key literals in CLI modules");
});

const topLevelCommands = {
  ORCHESTRATOR: "orchestrator",
  GITHUB: "github",
  BOOTSTRAP: "bootstrap",
  ACTIVATE: "activate",
  INIT: "init",
  VALIDATE: "validate",
  UPGRADE: "upgrade",
  MIGRATE: "migrate",
  INSTALL_GLOBAL: "install-global",
};

test("constants module exports CLI_COMMANDS with every top-level grait command", async () => {
  const group = (await loadConstantsModule()).CLI_COMMANDS;
  for (const [key, value] of Object.entries(topLevelCommands))
    assertPublicEqual(group?.[key], value, `CLI_COMMANDS.${key} value`);
});

test("top-level dispatch modules name grait commands only through CLI_COMMANDS", async () => {
  const offenders = await literalsInModules(
    ["src/cli.mjs", "src/runtime.mjs", "src/legacy-template.mjs"],
    Object.values(topLevelCommands),
    withoutExternalCommandArguments,
  );
  assertPublicEqual(offenders, "", "top-level command literals in dispatch modules");
});

test("internal runtime dispatch flags are defined once in the constants module", async () => {
  await assertSingleDefinition(
    ["--grait-internal-runtime", "--grait-internal-node-adapter"],
    "substring",
    "internal dispatch flags",
  );
});

test("npm install safety and transport flags are defined once in the constants module", async () => {
  await assertSingleDefinition(
    [
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      "--prefer-online",
      "--prefix",
    ],
    "flag",
    "npm flags",
  );
});

test("npm registry hosts are defined once in the constants module", async () => {
  await assertSingleDefinition(
    ["https://registry.npmjs.org", "https://npm.pkg.github.com"],
    "substring",
    "registry hosts",
  );
});

test("the npm scope is derived from PACKAGE_NAME and exported by the constants module", async () => {
  const constants = await loadConstantsModule();
  assertPublicEqual(constants.PACKAGE_NAME, "@rodush/grait", "PACKAGE_NAME value");
  assertPublicEqual(exportedValues(constants).includes("@rodush"), true, "exported npm scope");
  assertPublicEqual(
    await singleDefinitionProblems(["@rodush"], "substring"),
    "",
    "npm scope literals",
  );
});

test("the bare package name and packaged entry path are defined once in the constants module", async () => {
  const constants = await loadConstantsModule();
  const exported = exportedValues(constants);
  assertPublicEqual(exported.includes("grait"), true, "exported bare package name");
  assertPublicEqual(exported.includes("dist/cli.mjs"), true, "exported packaged entry path");
  const { constants: source } = await readToolingModules();
  assertPublicEqual(countStandaloneLiteral(source, "grait") <= 1, true, "bare name definitions");
  assertPublicEqual(
    await singleDefinitionProblems(["dist/cli.mjs"], "substring"),
    "",
    "packaged entry path literals",
  );
  assertPublicEqual(
    await literalsInModules(
      ["src/installation-revision.mjs", "scripts/pack-package.mjs"],
      ["grait"],
    ),
    "",
    "bare package name literals",
  );
});

test("no tooling module aliases PACKAGE_NAME under another name", async () => {
  const distribution = await import("../scripts/lib/package-distribution.mjs");
  const aliases = Object.entries(distribution)
    .filter(([name, value]) => value === "@rodush/grait" && name !== "PACKAGE_NAME")
    .map(([name]) => `package-distribution:${name}`);
  for (const { repositoryPath, source } of (await readToolingModules()).others)
    if (/\bregistryPackage\b|\bPACKAGE_NAME\s+as\b/.test(source)) aliases.push(repositoryPath);
  assertPublicEqual(aliases.join(", "), "", "PACKAGE_NAME aliases");
});

const workflowRoleValues = {
  ORCHESTRATOR: "orchestrator",
  TRIAGE: "triage",
  TEST: "test",
  IMPLEMENT: "implement",
  REVIEW: "review",
  FIX: "fix",
};
const decisionActionValues = { FIX: "fix", RETHINK: "rethink", REVIEW: "review", PAUSE: "pause" };

test("constants module exports WORKFLOW_ROLES, WORKER_ROLES and DECISION_ACTIONS", async () => {
  const constants = await loadConstantsModule();
  for (const [key, value] of Object.entries(workflowRoleValues))
    assertPublicEqual(constants.WORKFLOW_ROLES?.[key], value, `WORKFLOW_ROLES.${key} value`);
  for (const [key, value] of Object.entries(decisionActionValues))
    assertPublicEqual(constants.DECISION_ACTIONS?.[key], value, `DECISION_ACTIONS.${key} value`);
  assertPublicEqual(
    Array.isArray(constants.WORKER_ROLES) && constants.WORKER_ROLES.join(","),
    "test,implement,fix",
    "WORKER_ROLES order",
  );
});

test("workflowRoles derives from WORKFLOW_ROLES and role modules use no role literals", async () => {
  const { workflowRoles } = await import("../scripts/lib/role-profiles.mjs");
  assertPublicEqual(
    workflowRoles.join(","),
    "orchestrator,triage,test,implement,review,fix",
    "workflowRoles order",
  );
  const offenders = await literalsInModules(
    [
      "scripts/lib/role-profiles.mjs",
      "scripts/lib/worker-handoff.mjs",
      "scripts/lib/harnesses.mjs",
      "scripts/lib/harness-runtime.mjs",
      "scripts/orchestrator.mjs",
    ],
    Object.values(workflowRoleValues),
    withoutExternalCommandArguments,
  );
  assertPublicEqual(offenders, "", "workflow role literals");
});

test("orchestrator decision actions are named only through DECISION_ACTIONS", async () => {
  const offenders = await literalsInModules(
    ["scripts/lib/policy.mjs", "scripts/lib/orchestrator.mjs", "scripts/orchestrator.mjs"],
    Object.values(decisionActionValues),
    withoutExternalCommandArguments,
  );
  assertPublicEqual(offenders, "", "decision action literals");
});

const skillRoots = {
  codex: ".agents/skills",
  claude: ".claude/skills",
  copilot: ".github/skills",
};

test("constants module maps each harness to its skill root and defines each root once", async () => {
  const constants = await loadConstantsModule();
  const maps = Object.values(constants).filter(
    (group) =>
      group &&
      typeof group === "object" &&
      Object.entries(skillRoots).every(([harness, root]) => group[harness] === root),
  );
  assertPublicEqual(maps.length, 1, "harness-keyed skill root maps");
  await assertSingleDefinition(Object.values(skillRoots), "standalone", "skill roots");
});

test("repository artifact paths are defined once in the constants module", async () => {
  await assertSingleDefinition(
    [
      "workflow.config.json",
      ".github/CODEOWNERS",
      ".codex/config.toml",
      ".github/copilot-instructions.md",
      "AGENTS.md",
      "CLAUDE.md",
      "config/codex.toml",
      "automation/agents.json",
      "automation/policy/shared.md",
    ],
    "standalone",
    "artifact paths",
  );
});

test("src modules name repository variables and setup-state keys only through constants", async () => {
  const offenders = [];
  const names = Object.values(expectedGroups.REPOSITORY_VARIABLES).concat(
    "PROJECT_OWNER",
    "PROJECT_NUMBER",
  );
  const keys = Object.values(expectedGroups.SETUP_STATE_KEYS);
  for (const { repositoryPath, source } of (await readToolingModules()).others) {
    if (!repositoryPath.startsWith("src/")) continue;
    for (const value of [...names, ...keys])
      if (countStandaloneLiteral(source, value) || source.includes(`/variables/${value}`))
        offenders.push(`${repositoryPath}:${value}`);
  }
  assertPublicEqual(offenders.join(", "), "", "src repository variable and setup-state literals");
});

test("setup error codes are defined once in the constants module", async () => {
  await assertSingleDefinition(
    ["RULESET_SETUP_PENDING", "SETUP_INTERRUPTED"],
    "standalone",
    "setup error codes",
  );
});

test("setup exit codes 2 and 130 are named constants rather than inline numbers", async () => {
  const { constants } = await readToolingModules();
  assertPublicEqual(constants.match(/\b130\b/g)?.length ?? 0, 1, "constants 130 definitions");
  const inlineExitCode =
    /(?:status|exitCode)\s*=\s*(?:2|130)\b|\?\s*(?:2|130)\s*:|code\s*===?\s*(?:2|130)\b|\b130\b/;
  const offenders = [];
  for (const module of [
    "src/cli.mjs",
    "src/installer-services.mjs",
    "scripts/activate.mjs",
    "scripts/bootstrap.mjs",
  ])
    if (inlineExitCode.test(await readScriptModule(module))) offenders.push(module);
  assertPublicEqual(offenders.join(", "), "", "inline setup exit codes");
});

test("GitHub REST API base URL, media type and version are defined once in the constants module", async () => {
  await assertSingleDefinition(
    ["https://api.github.com", "application/vnd.github+json", "2026-03-10"],
    "substring",
    "GitHub API protocol values",
  );
});

test("GitHub review states are defined once in the constants module", async () => {
  await assertSingleDefinition(
    ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"],
    "standalone",
    "review states",
  );
});

test("shared CLI error messages and the test file placeholder are defined once in the constants module", async () => {
  await assertSingleDefinition(
    [
      "Ten review rounds exhausted",
      "Choose either --plan or --yes",
      "Invalid Project number",
      "Provide --repo OWNER/REPOSITORY",
    ],
    "substring",
    "shared messages",
  );
  await assertSingleDefinition(["{testFiles}"], "standalone", "test file placeholder");
});

/**
 * Lists module-scoped literal occurrences of values at the cited review sites.
 * @param {Object.<string, string[]>} valuesByModule Banned standalone literals keyed by module.
 * @returns {Promise<string>} Comma-separated `module:value` offenders.
 */
async function citedLiterals(valuesByModule) {
  const offenders = [];
  for (const [module, values] of Object.entries(valuesByModule))
    offenders.push(await literalsInModules([module], values, withoutExternalCommandArguments));
  return offenders.filter(Boolean).join(", ");
}

async function assertExported(values, label) {
  const exported = exportedValues(await loadConstantsModule());
  const missing = values.filter((value) => !exported.includes(value));
  assertPublicEqual(missing.join(", "), "", `${label} missing from constants exports`);
}

async function assertConstantsDefineOnce(values, kind, label) {
  const { constants } = await readToolingModules();
  const problems = values
    .map((value) => [value, literalCounters[kind](constants, value)])
    .filter(([, count]) => count !== 1)
    .map(([value, count]) => `${value} defined ${count}x`);
  assertPublicEqual(problems.join(", "), "", `${label} not defined once in constants`);
}

async function substringsInModules(modules, values) {
  const offenders = [];
  for (const module of modules) {
    const source = await readScriptModule(module);
    for (const value of values) if (source.includes(value)) offenders.push(`${module}:${value}`);
  }
  return offenders.join(", ");
}

test("review-loop actions human-merge and wait-ci are defined once in the constants module", async () => {
  const constants = await loadConstantsModule();
  assertPublicEqual(
    constants.DECISION_ACTIONS?.HUMAN_MERGE,
    "human-merge",
    "DECISION_ACTIONS.HUMAN_MERGE value",
  );
  await assertExported(["wait-ci"], "wait-ci action");
  await assertSingleDefinition(["human-merge", "wait-ci"], "standalone", "review-loop actions");
});

test("the DISMISSED review state is defined once in the constants module", async () => {
  await assertSingleDefinition(["DISMISSED"], "standalone", "DISMISSED review state");
});

test("constants module exports REVIEW_VERDICTS and defines each verdict once", async () => {
  const constants = await loadConstantsModule();
  for (const verdict of ["APPROVE", "REQUEST_CHANGES", "COMMENT"])
    assertPublicEqual(constants.REVIEW_VERDICTS?.[verdict], verdict, `REVIEW_VERDICTS.${verdict}`);
  await assertSingleDefinition(["APPROVE", "REQUEST_CHANGES", "COMMENT"], "standalone", "verdicts");
});

const githubStateValues = ["open", "closed", "completed", "success", "failure", "error"];

test("GitHub PR, check and commit-status states are defined once in the constants module", async () => {
  await assertExported(githubStateValues, "GitHub states");
  await assertConstantsDefineOnce(githubStateValues, "standalone", "GitHub states");
  const offenders = await citedLiterals({
    "scripts/lib/orchestrator.mjs": githubStateValues,
    "scripts/lib/policy.mjs": ["closed", "completed"],
    "src/installation-merge.mjs": ["open"],
    "scripts/activate.mjs": ["success"],
    "scripts/release.mjs": ["success"],
  });
  assertPublicEqual(offenders, "", "GitHub state literals at cited sites");
});

const rulesetEnforcementValues = ["pending", "active", "unenforced", "staged"];

test("RULESET_ENFORCEMENT values are defined once and shared by bootstrap and activate", async () => {
  await assertExported(rulesetEnforcementValues, "ruleset enforcement states");
  await assertConstantsDefineOnce(rulesetEnforcementValues, "standalone", "enforcement states");
  const offenders = await citedLiterals({
    "scripts/bootstrap.mjs": ["pending"],
    "scripts/activate.mjs": rulesetEnforcementValues,
    "scripts/lib/ruleset-setup.mjs": ["active", "unenforced", "staged"],
    "scripts/lib/setup-state.mjs": ["active", "unenforced"],
  });
  const activate = await readScriptModule("scripts/activate.mjs");
  const localCopy = /\bPENDING_ENFORCEMENT\b/.test(activate) ? "scripts/activate.mjs:local" : "";
  assertPublicEqual(
    [offenders, localCopy].filter(Boolean).join(", "),
    "",
    "ruleset enforcement literals",
  );
});

test("AUTOMATION_ENABLED values true and false are defined once in the constants module", async () => {
  await assertExported(["true", "false"], "AUTOMATION_ENABLED values");
  await assertConstantsDefineOnce(["true", "false"], "standalone", "AUTOMATION_ENABLED values");
  const values = ["true", "false"];
  const offenders = await citedLiterals({
    "scripts/setup.mjs": values,
    "scripts/bootstrap.mjs": values,
    "scripts/activate.mjs": values,
    "scripts/lib/local-context.mjs": values,
    "src/installer-services.mjs": values,
  });
  assertPublicEqual(offenders, "", "AUTOMATION_ENABLED value literals");
});

const remainingSharedMessages = [
  "This checkout is configured for another repository",
  "Include the applying administrator among --maintainers",
  "Interactive confirmation is required; inspect --plan and use --yes to authorize it explicitly",
  "Setup cancelled before applying this step",
];

test("remaining shared error messages are ERROR_MESSAGES values defined once", async () => {
  const messages = Object.values((await loadConstantsModule()).ERROR_MESSAGES ?? {});
  const missing = remainingSharedMessages.filter((message) => !messages.includes(message));
  assertPublicEqual(missing.join(" | "), "", "ERROR_MESSAGES missing shared messages");
  await assertSingleDefinition(remainingSharedMessages, "substring", "shared messages");
});

test("harness-choice messages keep their text and list harnesses from SUPPORTED_HARNESSES", async () => {
  const { validateTarget } = await import("../src/installation-record.mjs");
  assert.throws(
    () => validateTarget({ repository: "owner/repository", harness: "unknown", version: "1.0.0" }),
    { message: "Choose codex, claude, or copilot" },
  );
  const { generateProjectArtifacts } = await import("../src/project-policy.mjs");
  await assert.rejects(generateProjectArtifacts({ harness: "unknown", version: "1.0.0" }), {
    message: "Choose a supported harness: codex, claude, or copilot",
  });
  assertPublicEqual(
    await substringsInModules(
      ["src/installation-record.mjs", "src/project-policy.mjs"],
      ["codex, claude, or copilot"],
    ),
    "",
    "inline harness lists in harness-choice messages",
  );
});

test("installer workflow paths are built from one workflow directory constant", async () => {
  const exported = exportedValues(await loadConstantsModule());
  assertPublicEqual(
    exported.some((value) => value === ".github/workflows" || value === ".github/workflows/"),
    true,
    "exported workflow directory",
  );
  await assertConstantsDefineOnce([".github/workflows"], "substring", "workflow directory");
  assertPublicEqual(
    await substringsInModules(
      ["src/installation-record.mjs", "src/installer.mjs", "src/migration.mjs", "src/upgrade.mjs"],
      [".github/workflows/${"],
    ),
    "",
    "workflow paths built from a literal directory",
  );
});

test("CI workflow file, CODEOWNERS fallbacks and default ownership text are defined once", async () => {
  await assertExported(["ci.yml", "CODEOWNERS", "docs/CODEOWNERS"], "repository paths");
  await assertSingleDefinition(["ci.yml"], "substring", "CI workflow file");
  await assertSingleDefinition(["CODEOWNERS", "docs/CODEOWNERS"], "standalone", "CODEOWNERS paths");
  await assertSingleDefinition(
    ["# Human ownership is required for every change."],
    "substring",
    "default CODEOWNERS text",
  );
});

test("setup directory names and the CLI source entry are defined once", async () => {
  await assertExported(["grait-setup", "issue-scratch", "src/cli.mjs"], "setup and source paths");
  await assertSingleDefinition(
    ["grait-setup", "issue-scratch", "src/cli.mjs"],
    "standalone",
    "setup and source paths",
  );
});

const reasoningLevels = ["low", "medium", "high", "xhigh", "max"];

test("default harness and supported engines come from HARNESS and SUPPORTED_HARNESSES", async () => {
  const installer = withoutExternalCommandArguments(await readScriptModule("src/installer.mjs"));
  const offenders = ["codex", "claude", "copilot"]
    .filter((harness) => countStandaloneLiteral(installer, harness))
    .map((harness) => `src/installer.mjs:${harness}`);
  const initContext = await readScriptModule("src/init-context.mjs");
  if (/return\s+(["'`])codex\1/.test(initContext)) offenders.push("src/init-context.mjs:codex");
  assertPublicEqual(offenders.join(", "), "", "literal harness defaults");
});

test("default reasoning and shared effort levels are defined once in the constants module", async () => {
  await assertExported(["medium"], "default reasoning");
  await assertConstantsDefineOnce(reasoningLevels, "standalone", "effort levels");
  const offenders = await citedLiterals({
    "src/installer.mjs": ["medium"],
    "scripts/setup.mjs": ["medium"],
    "scripts/lib/harness-runtime.mjs": ["medium"],
    "scripts/lib/role-profiles.mjs": reasoningLevels,
    "scripts/lib/policy.mjs": reasoningLevels,
  });
  assertPublicEqual(offenders, "", "reasoning level literals");
});

test("npm allow-git, no-global, json and registry flags are NPM_FLAGS values defined once", async () => {
  const flags = Object.values((await loadConstantsModule()).NPM_FLAGS ?? {});
  const missing = ["--allow-git=root", "--no-global", "--json"].filter((f) => !flags.includes(f));
  if (!flags.includes("--registry") && !flags.includes("--registry=")) missing.push("--registry");
  assertPublicEqual(missing.join(", "), "", "NPM_FLAGS missing flags");
  await assertSingleDefinition(["--allow-git=root", "--no-global"], "flag", "npm policy flags");
  await assertConstantsDefineOnce(["--json"], "standalone", "npm json flag");
  const offenders = [
    await literalsInModules(
      ["scripts/pack-package.mjs", "scripts/publish-package.mjs"],
      ["--json"],
    ),
  ];
  for (const { repositoryPath, source } of (await readToolingModules()).others)
    for (const fragment of ["--registry", ":registry"])
      if (source.includes(fragment)) offenders.push(`${repositoryPath}:${fragment}`);
  assertPublicEqual(offenders.filter(Boolean).join(", "), "", "inline npm json and registry flags");
});

test("the node adapter literal-files flag is defined once and shared", async () => {
  await assertExported(["--literal-files"], "node adapter flag");
  await assertSingleDefinition(["--literal-files"], "substring", "node adapter flag");
});

test("the Git package source pattern derives from GITHUB_URL and SOURCE_REPOSITORY", async () => {
  const source = await readScriptModule("src/installation-revision.mjs");
  const offenders = ["github\\.com", "rodush"].filter((fragment) => source.includes(fragment));
  assertPublicEqual(offenders.join(", "), "", "hard-coded Git source pattern fragments");
});

test("init re-invocation names its command and options through CLI_COMMANDS and CLI_OPTIONS", async () => {
  const constants = await loadConstantsModule();
  assertPublicEqual(
    Object.values(constants.CLI_OPTIONS ?? {}).includes("cwd"),
    true,
    "CLI_OPTIONS includes cwd",
  );
  const source = await readScriptModule("src/installation-cli.mjs");
  const offenders = ["--cwd", "init", "--revision", "--revision="].filter((value) =>
    countStandaloneLiteral(source, value),
  );
  assertPublicEqual(offenders.join(", "), "", "src/installation-cli.mjs literal argv");
});
