import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_ROOTS, HARNESS, REPOSITORY_FILES } from "./constants.mjs";

const MISSING_FILE_CODE = "ENOENT";

/** Directories, relative to the repository root, whose Markdown is shared GRAIT guidance. */
export const CLI_FORM_SCANNED_DIRECTORIES = ["docs", "automation"];
/** Shared guidance files at the repository root. */
export const CLI_FORM_SCANNED_FILES = [REPOSITORY_FILES.AGENTS_INSTRUCTIONS, "CONTRIBUTING.md"];
/** Text that excuses npm CLI commands on its own line and the line that follows. */
export const CLI_FORM_EXCEPTION_MARKER = "cli-form: exception";

const MARKDOWN_EXTENSION = ".md";
const ROLE_DEFINITION_PREFIX = "grait-";
const ROLE_DEFINITION_EXTENSIONS = {
  [HARNESS.CODEX]: ".toml",
  [HARNESS.CLAUDE]: MARKDOWN_EXTENSION,
  [HARNESS.COPILOT]: ".agent.md",
};
const NPM_CLI_COMMAND_PATTERN = /npm run (?:orchestrator|github)\b/;
const NPM_FORM = "npm";
const LINE_SEPARATOR_PATTERN = /\r?\n/;

/**
 * Finds unmarked `npm run orchestrator` and `npm run github` commands. The installed `grait` CLI is
 * the entry point for both, so the npm form needs an explicit exception marker.
 * @param {Array<{path: string, text: string}>} documents - Repository-relative paths and contents.
 * @returns {Array<{path: string, line: number, form: string, message: string}>} One finding per
 *   offending line, sorted by path and then line.
 */
export function findCliFormMixes(documents) {
  const findings = [];
  for (const { path, text } of documents) {
    let previousLineMarked = false;
    text.split(LINE_SEPARATOR_PATTERN).forEach((line, index) => {
      const marked = line.includes(CLI_FORM_EXCEPTION_MARKER);
      if (!marked && !previousLineMarked && NPM_CLI_COMMAND_PATTERN.test(line)) {
        const lineNumber = index + 1;
        findings.push({
          path,
          line: lineNumber,
          form: NPM_FORM,
          message: `${path}:${lineNumber}: use the installed \`grait\` CLI instead of \`npm run\`, or mark an intentional exception with "${CLI_FORM_EXCEPTION_MARKER}" (see docs/grait-development.md#cli-entry-points)`,
        });
      }
      previousLineMarked = marked;
    });
  }
  return findings.sort(
    (left, right) =>
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) || left.line - right.line,
  );
}

/**
 * Collects matching files beneath a directory, returning '/'-separated relative paths.
 * @param {string} root - Repository root.
 * @param {string} directory - Directory relative to the root.
 * @param {(name: string) => boolean} matches - Selects files by name.
 * @returns {Promise<string[]>} Relative paths; empty when the directory is missing.
 */
async function matchingFiles(root, directory, matches) {
  let entries;
  try {
    entries = await readdir(join(root, directory), { withFileTypes: true });
  } catch (error) {
    if (error.code === MISSING_FILE_CODE) return [];
    throw error;
  }
  const result = [];
  for (const entry of entries) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) result.push(...(await matchingFiles(root, path, matches)));
    else if (entry.isFile() && matches(entry.name)) result.push(path);
  }
  return result;
}

/**
 * Reads a shared document, treating a missing file as absent.
 * @param {string} root - Repository root.
 * @param {string} path - Path relative to the root.
 * @returns {Promise<Array<{path: string, text: string}>>} The document, or nothing when missing.
 */
async function readDocument(root, path) {
  try {
    return [{ path, text: await readFile(join(root, path), "utf8") }];
  } catch (error) {
    if (error.code === MISSING_FILE_CODE) return [];
    throw error;
  }
}

/**
 * Checks shared docs, automation Markdown, root guidance, and generated role definitions for
 * unmarked npm CLI commands.
 * @param {string} root - Repository root.
 * @returns {Promise<Array<{path: string, line: number, form: string, message: string}>>} Findings.
 */
export async function checkRepositoryCliForms(root) {
  const paths = [
    ...CLI_FORM_SCANNED_FILES,
    ...(
      await Promise.all(
        CLI_FORM_SCANNED_DIRECTORIES.map((directory) =>
          matchingFiles(root, directory, (name) => name.endsWith(MARKDOWN_EXTENSION)),
        ),
      )
    ).flat(),
    ...(
      await Promise.all(
        Object.entries(ROLE_DEFINITION_EXTENSIONS).map(([harness, extension]) =>
          matchingFiles(
            root,
            AGENT_ROOTS[harness],
            (name) => name.startsWith(ROLE_DEFINITION_PREFIX) && name.endsWith(extension),
          ),
        ),
      )
    ).flat(),
  ];
  const documents = await Promise.all(paths.map((path) => readDocument(root, path)));
  return findCliFormMixes(documents.flat());
}
