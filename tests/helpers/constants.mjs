import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

export const scriptsDirectory = join(repositoryRoot, "scripts");

export const constantsModulePath = "scripts/lib/constants.mjs";

const constantsModuleUrl = new URL(`../../${constantsModulePath}`, import.meta.url);

function publicFailure(message, operator, expected, observed) {
  const error = new assert.AssertionError({ message, operator, expected, actual: observed });
  error.publicObservation = { operator, expected, observed };
  return error;
}

export async function loadConstantsModule() {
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

export function assertPublicEqual(observed, expected, message) {
  if (observed !== expected)
    throw publicFailure(message, "strictEqual", expected, observed ?? null);
}

export function groupValues(group) {
  return typeof group === "string" ? [group] : Object.values(group);
}

export async function listScriptModules(directory = scriptsDirectory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const modules = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) modules.push(...(await listScriptModules(path)));
    else if (entry.name.endsWith(".mjs")) modules.push(path);
  }
  return modules;
}

export function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function findInlinedLiterals(values) {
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

export async function readScriptModules() {
  const modules = [];
  for (const path of await listScriptModules()) {
    const repositoryPath = relative(repositoryRoot, path).replaceAll("\\", "/");
    if (repositoryPath === constantsModulePath) continue;
    modules.push({ repositoryPath, source: stripComments(await readFile(path, "utf8")) });
  }
  return modules;
}

export async function readScriptModule(repositoryPath) {
  return stripComments(await readFile(join(repositoryRoot, repositoryPath), "utf8"));
}

export async function countSubstringOutsideConstants(pattern) {
  let total = 0;
  const modules = new Set();
  for (const { repositoryPath, source } of await readScriptModules()) {
    const count = source.match(pattern)?.length ?? 0;
    if (count) modules.add(repositoryPath);
    total += count;
  }
  return { total, modules: [...modules].join(", ") };
}

export function countStandaloneLiteral(source, value) {
  return source.match(new RegExp(`(["'\`])${escapeRegExp(value)}\\1`, "g"))?.length ?? 0;
}

/**
 * Lists the parseArgs option keys that are written as identifiers or string literals.
 * @param {string} source Comment-stripped module source.
 * @returns {string[]} Literal option keys.
 */
export function literalParseArgsOptionKeys(source) {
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

/**
 * Blanks the argument arrays passed to `command("git", [...])`, whose tokens are Git
 * subcommands rather than CLI task names.
 * @param {string} source Comment-stripped module source.
 * @returns {string} Source without Git argument arrays.
 */
export function withoutGitArguments(source) {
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

export const sourceDirectory = join(repositoryRoot, "src");

/**
 * Reads every comment-stripped tooling module under `scripts/` and `src/`, separating the
 * constants module from the others.
 * @returns {Promise<{constants: string, others: {repositoryPath: string, source: string}[]}>}
 */
export async function readToolingModules() {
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
export function withoutExternalCommandArguments(source) {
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

export function countSubstring(source, value) {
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
export async function singleDefinitionProblems(values, kind) {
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

export async function assertSingleDefinition(values, kind, label) {
  assertPublicEqual(await singleDefinitionProblems(values, kind), "", `${label} not defined once`);
}

export async function literalsInModules(modules, values, prepare = (source) => source) {
  const offenders = [];
  for (const module of modules) {
    const source = prepare(await readScriptModule(module));
    for (const value of values)
      if (countStandaloneLiteral(source, value)) offenders.push(`${module}:${value}`);
  }
  return offenders.join(", ");
}

export function exportedValues(constants) {
  return Object.values(constants).flatMap((value) =>
    value && typeof value === "object" ? [value, ...Object.values(value)] : [value],
  );
}

/**
 * Records the URL and headers of each request and answers with an empty JSON object.
 * @returns {{fetcher: Function, requests: {url: string, headers: object}[]}} Stub and log.
 */
export function recordingFetcher() {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url: String(url), headers: options?.headers ?? {} });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetcher, requests };
}

/**
 * Lists module-scoped literal occurrences of values at the cited review sites.
 * @param {Object.<string, string[]>} valuesByModule Banned standalone literals keyed by module.
 * @returns {Promise<string>} Comma-separated `module:value` offenders.
 */
export async function citedLiterals(valuesByModule) {
  const offenders = [];
  for (const [module, values] of Object.entries(valuesByModule))
    offenders.push(await literalsInModules([module], values, withoutExternalCommandArguments));
  return offenders.filter(Boolean).join(", ");
}

export async function assertExported(values, label) {
  const exported = exportedValues(await loadConstantsModule());
  const missing = values.filter((value) => !exported.includes(value));
  assertPublicEqual(missing.join(", "), "", `${label} missing from constants exports`);
}

export async function assertConstantsDefineOnce(values, kind, label) {
  const { constants } = await readToolingModules();
  const problems = values
    .map((value) => [value, literalCounters[kind](constants, value)])
    .filter(([, count]) => count !== 1)
    .map(([value, count]) => `${value} defined ${count}x`);
  assertPublicEqual(problems.join(", "), "", `${label} not defined once in constants`);
}

export async function substringsInModules(modules, values) {
  const offenders = [];
  for (const module of modules) {
    const source = await readScriptModule(module);
    for (const value of values) if (source.includes(value)) offenders.push(`${module}:${value}`);
  }
  return offenders.join(", ");
}

// Round-6 review corrections (findings 9, 12, 15, 16, 17, 19, 20, 21, 22).

/**
 * Lists every tooling module, constants module included, whose source matches a pattern.
 * @param {RegExp|string} pattern Substring or regular expression.
 * @returns {Promise<string[]>} Repository paths of matching modules.
 */
export async function toolingModulesMatching(pattern) {
  const { constants, others } = await readToolingModules();
  const matches = (source) =>
    typeof pattern === "string" ? source.includes(pattern) : pattern.test(source);
  return [{ repositoryPath: constantsModulePath, source: constants }, ...others]
    .filter(({ source }) => matches(source))
    .map(({ repositoryPath }) => repositoryPath);
}

/**
 * Reports cited modules whose source matches any banned pattern.
 * @param {Object.<string, (RegExp|string)[]>} patternsByModule Banned patterns keyed by module.
 * @returns {Promise<string>} Comma-separated `module:pattern` offenders.
 */
export async function citedPatterns(patternsByModule) {
  const offenders = [];
  for (const [module, patterns] of Object.entries(patternsByModule)) {
    const source = await readScriptModule(module);
    for (const pattern of patterns)
      if (typeof pattern === "string" ? source.includes(pattern) : pattern.test(source))
        offenders.push(`${module}:${pattern}`);
  }
  return offenders.join(", ");
}

/**
 * Reports cited modules that do not reference a shared identifier.
 * @param {Object.<string, string[]>} namesByModule Required identifiers keyed by module.
 * @returns {Promise<string>} Comma-separated `module:name` omissions.
 */
export async function missingReferences(namesByModule) {
  const missing = [];
  for (const [module, names] of Object.entries(namesByModule)) {
    const source = await readScriptModule(module);
    for (const name of names)
      if (!new RegExp(`\\b${escapeRegExp(name)}\\b`).test(source))
        missing.push(`${module}:${name}`);
  }
  return missing.join(", ");
}

/**
 * Plans a fresh installation in a temporary Git repository.
 * @param {import("node:test").TestContext} t Test context owning the cleanup.
 * @param {object} [overrides={}] Installation input overrides.
 * @returns {Promise<object>} The installation plan.
 */
export async function planFreshInstallation(t, overrides = {}) {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const { planInstallation } = await import("../../src/installer.mjs");
  const root = await mkdtemp(join(tmpdir(), "grait-constants-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return planInstallation({
    root,
    repo: "acme/service",
    harness: "codex",
    maintainers: ["operator"],
    verifiedRevision: "b2".repeat(20),
    version: "0.2.0",
    ...overrides,
  });
}

// Round-8 maintainer direction: keep external tool flags, one-time messages and context-obvious
// strings inline, import shared values from the constants module directly, and handle one
// vocabulary consistently.

/**
 * Returns the source of a top-level function declaration, from its keyword to its closing brace.
 * @param {string} source Comment-stripped module source.
 * @param {string} name Function name.
 * @returns {string} Function source, or an empty string when the function is absent.
 */
export function functionSource(source, name) {
  const start = source.search(new RegExp(`(?:async\\s+)?function\\s+${escapeRegExp(name)}\\(`));
  if (start < 0) return "";
  const end = source.indexOf("\n}", start);
  return source.slice(start, end < 0 ? undefined : end + 2);
}
