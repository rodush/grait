import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Directories, relative to the repository root, whose Markdown is shared GRAIT guidance. */
export const CLI_FORM_SCANNED_DIRECTORIES = ["docs", "automation"];
/** Text that excuses CLI form occurrences on its own line and the line that follows. */
export const CLI_FORM_EXCEPTION_MARKER = "cli-form: exception";

const MARKDOWN_EXTENSION = ".md";
const CLI_FORM_PATTERNS = {
  npm: /npm run (?:orchestrator|github)\b/g,
  // A preceding word character, slash, at sign, dot, or hyphen marks a slug, path, or name.
  grait: /(?<![\w/@.-])grait (?:orchestrator|github)\b/g,
};
const CLI_FORM_LABELS = {
  npm: "`npm run <cli> -- <cmd>`",
  grait: "`grait <cli> <cmd>`",
};

/**
 * Lists the CLI form occurrences on one line in column order.
 * @param {string} line - Line text.
 * @returns {Array<{form: string, index: number}>} Occurrences with their forms.
 */
function lineCliForms(line) {
  return Object.entries(CLI_FORM_PATTERNS)
    .flatMap(([form, pattern]) => [...line.matchAll(pattern)].map(({ index }) => ({ form, index })))
    .sort((left, right) => left.index - right.index);
}

/**
 * Finds lines that use a different CLI entry-point form than the file's first unmarked one.
 * @param {Array<{path: string, text: string}>} documents - Repository-relative paths and contents.
 * @returns {Array<{path: string, line: number, form: string, message: string}>} Findings sorted by
 *   path and then line; empty when every file uses one form or marks its exceptions.
 */
export function findCliFormMixes(documents) {
  const findings = [];
  for (const { path, text } of documents) {
    let fileForm;
    let excusedLine = 0;
    text.split(/\r?\n/).forEach((line, index) => {
      const lineNumber = index + 1;
      if (line.includes(CLI_FORM_EXCEPTION_MARKER)) excusedLine = lineNumber + 1;
      else if (lineNumber !== excusedLine) {
        const forms = lineCliForms(line).map(({ form }) => form);
        fileForm ??= forms[0];
        const offending = forms.find((form) => form !== fileForm);
        if (offending)
          findings.push({
            path,
            line: lineNumber,
            form: offending,
            message: `${path}:${lineNumber}: uses ${CLI_FORM_LABELS[offending]} but the file already uses ${CLI_FORM_LABELS[fileForm]}; use one form per file or mark the exception with "${CLI_FORM_EXCEPTION_MARKER}" (see docs/grait-development.md#cli-entry-points)`,
          });
      }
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
    if (error.code === "ENOENT") return [];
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
 * Checks shared docs and automation Markdown for unexplained CLI entry-point form mixes.
 * @param {string} root - Repository root.
 * @returns {Promise<Array<{path: string, line: number, form: string, message: string}>>} Findings.
 */
export async function checkRepositoryCliForms(root) {
  const paths = (
    await Promise.all(
      CLI_FORM_SCANNED_DIRECTORIES.map((directory) => markdownFiles(root, directory)),
    )
  ).flat();
  const documents = await Promise.all(
    paths.map(async (path) => ({ path, text: await readFile(join(root, path), "utf8") })),
  );
  return findCliFormMixes(documents);
}
