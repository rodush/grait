import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as babel from "prettier/plugins/babel";

const testsDirectory = fileURLToPath(new URL("..", import.meta.url));
const helpersDirectory = join(testsDirectory, "helpers");
const HELPER_FILE_SUFFIX = ".mjs";
const TEST_FILE_SUFFIX = ".test.mjs";
const FUNCTION_VALUE_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
const HELPER_DECLARATION_TYPES = new Set(["FunctionDeclaration", "ClassDeclaration"]);
const WHITESPACE = /\s+/g;
const NEXT_HEADING = /^## /m;

/**
 * Lists the test files that the runner executes.
 * @returns {Promise<string[]>} Absolute paths of `tests/*.test.mjs`.
 */
export async function listTestFiles() {
  return (await readdir(testsDirectory))
    .filter((name) => name.endsWith(TEST_FILE_SUFFIX))
    .sort()
    .map((name) => join(testsDirectory, name));
}

/**
 * Lists the helper modules under `tests/helpers`.
 * @returns {Promise<string[]>} Absolute paths of the helper modules.
 */
export async function listHelperFiles() {
  return (await readdir(helpersDirectory))
    .filter((name) => name.endsWith(HELPER_FILE_SUFFIX))
    .sort()
    .map((name) => join(helpersDirectory, name));
}

/**
 * Finds helpers whose bodies are identical across modules, ignoring the helper's name and whitespace.
 * @param {{path: string, source: string}[]} modules - Helper modules and their source text.
 * @returns {{names: string[], paths: string[]}[]} Each group of copied helpers.
 */
export function findDuplicateHelpers(modules) {
  const groups = new Map();
  for (const { path, source } of modules)
    for (const { name, text } of findHelperDefinitions(source)) {
      const key = text.replace(name, "").replace(WHITESPACE, "");
      const group = groups.get(key) ?? { names: [], paths: [] };
      group.names.push(name);
      group.paths.push(path);
      groups.set(key, group);
    }
  return [...groups.values()].filter(({ paths }) => new Set(paths).size > 1);
}

/**
 * Reads a file as UTF-8 text.
 * @param {string} path - File path.
 * @returns {Promise<string>} File contents.
 */
export function readText(path) {
  return readFile(path, "utf8");
}

/**
 * Finds module-level helper definitions: function and class declarations, and constants or
 * variables that hold a function. Callbacks passed directly to the test runner are not helpers.
 * @param {string} source - Module source text.
 * @returns {{name: string, line: number, text: string}[]} Each helper's name, line and source text.
 */
export function findHelperDefinitions(source) {
  const helpers = [];
  for (const statement of babel.parsers.babel.parse(source, {}).program.body) {
    const declaration = statement.declaration ?? statement;
    if (HELPER_DECLARATION_TYPES.has(declaration.type))
      helpers.push({
        name: declaration.id.name,
        line: declaration.loc.start.line,
        text: source.slice(declaration.start, declaration.end),
      });
    else if (declaration.type === "VariableDeclaration")
      for (const { id, init } of declaration.declarations)
        if (FUNCTION_VALUE_TYPES.has(init?.type))
          helpers.push({
            name: id.name ?? "(pattern)",
            line: declaration.loc.start.line,
            text: source.slice(init.start, init.end),
          });
  }
  return helpers;
}

/**
 * Extracts the body of a level-two section of a Markdown document.
 * @param {string} markdown - Markdown text.
 * @param {string} title - Section title without the leading hashes.
 * @returns {string} The section body, or an empty string when the heading is missing.
 */
export function extractMarkdownSectionBody(markdown, title) {
  const heading = new RegExp(`^## ${title}\\s*$`, "m");
  const start = markdown.search(heading);
  if (start < 0) return "";
  const rest = markdown.slice(start).replace(heading, "");
  const end = rest.search(NEXT_HEADING);
  return end < 0 ? rest : rest.slice(0, end);
}
