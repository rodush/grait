import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { REPOSITORY_FILES } from "./constants.mjs";

const MISSING_FILE_CODE = "ENOENT";

/** Directories, relative to the repository root, whose Markdown is shared GRAIT guidance. */
export const CLI_FORM_SCANNED_DIRECTORIES = ["docs", "automation"];
/** Shared guidance files at the repository root. */
export const CLI_FORM_SCANNED_FILES = [REPOSITORY_FILES.AGENTS_INSTRUCTIONS, "CONTRIBUTING.md"];
/** Text that excuses npm CLI commands on its own line and the line that follows. */
export const CLI_FORM_EXCEPTION_MARKER = "cli-form: exception";

const MARKDOWN_EXTENSION = ".md";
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
 * Collects Markdown files beneath a directory, returning '/'-separated relative paths.
 * @param {string} root - Repository root.
 * @param {string} directory - Directory relative to the root.
 * @returns {Promise<string[]>} Relative Markdown paths; empty when the directory is missing.
 */
async function markdownFiles(root, directory) {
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
    if (entry.isDirectory()) result.push(...(await markdownFiles(root, path)));
    else if (entry.isFile() && entry.name.endsWith(MARKDOWN_EXTENSION)) result.push(path);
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
 * Checks shared docs, automation Markdown, and root guidance for unmarked npm CLI commands.
 * @param {string} root - Repository root.
 * @returns {Promise<Array<{path: string, line: number, form: string, message: string}>>} Findings.
 */
export async function checkRepositoryCliForms(root) {
  const paths = [
    ...CLI_FORM_SCANNED_FILES,
    ...(
      await Promise.all(
        CLI_FORM_SCANNED_DIRECTORIES.map((directory) => markdownFiles(root, directory)),
      )
    ).flat(),
  ];
  const documents = await Promise.all(paths.map((path) => readDocument(root, path)));
  return findCliFormMixes(documents.flat());
}
