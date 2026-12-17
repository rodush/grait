import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as babel from "prettier/plugins/babel";

const testsDirectory = fileURLToPath(new URL("..", import.meta.url));
const TEST_FILE_SUFFIX = ".test.mjs";
const FUNCTION_VALUE_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
const HELPER_DECLARATION_TYPES = new Set(["FunctionDeclaration", "ClassDeclaration"]);
const VALIDATION_HEADING = /^## Validation\s*$/m;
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
 * @returns {{name: string, line: number}[]} Each helper's name and line.
 */
export function findHelperDefinitions(source) {
  const helpers = [];
  for (const statement of babel.parsers.babel.parse(source, {}).program.body) {
    const declaration = statement.declaration ?? statement;
    if (HELPER_DECLARATION_TYPES.has(declaration.type))
      helpers.push({ name: declaration.id.name, line: declaration.loc.start.line });
    else if (declaration.type === "VariableDeclaration")
      for (const { id, init } of declaration.declarations)
        if (FUNCTION_VALUE_TYPES.has(init?.type))
          helpers.push({ name: id.name ?? "(pattern)", line: declaration.loc.start.line });
  }
  return helpers;
}

/**
 * Extracts the Validation section of the coding guidelines.
 * @param {string} guidelines - Markdown text of `docs/coding-guidelines.md`.
 * @returns {string} The section body, or an empty string when the heading is missing.
 */
export function validationSection(guidelines) {
  const start = guidelines.search(VALIDATION_HEADING);
  if (start < 0) return "";
  const rest = guidelines.slice(start).replace(VALIDATION_HEADING, "");
  const end = rest.search(NEXT_HEADING);
  return end < 0 ? rest : rest.slice(0, end);
}
