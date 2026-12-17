import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { generateHarnessFiles } from "../../scripts/lib/harnesses.mjs";

export const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

const cliFormModule = new URL("../../scripts/lib/cli-form.mjs", import.meta.url);

const sharedDirectories = ["docs", "automation"];

const sharedRootFiles = ["AGENTS.md", "CONTRIBUTING.md"];

const roleDefinitionPattern = /^\.(?:claude|codex|github)\/agents\//;

/**
 * Loads the CLI form checker, turning a missing module into an assertion failure.
 * @returns {Promise<object>} The checker module exports.
 */
export async function loadCliForm() {
  try {
    return await import(cliFormModule);
  } catch (error) {
    assert.fail(`scripts/lib/cli-form.mjs is unavailable: ${error.code || error.message}`);
  }
}

/**
 * Builds a document from lines so line numbers in assertions stay explicit.
 * @param {string} path - Repository-relative path.
 * @param {string[]} lines - Document lines.
 * @returns {{path: string, text: string}} Document input.
 */
export const documentOf = (path, lines) => ({ path, text: `${lines.join("\n")}\n` });

export const locations = (findings) =>
  findings.map(({ path, line, form }) => ({ path, line, form }));

/**
 * Writes repository-relative files beneath a temporary root.
 * @param {string} root - Temporary repository root.
 * @param {Record<string, string[]>} files - Lines by repository-relative path.
 * @returns {Promise<void>} Resolves once every file is written.
 */
export async function writeFiles(root, files) {
  for (const [path, lines] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `${lines.join("\n")}\n`);
  }
}

/**
 * Reads the shared Markdown that instructs contributors and agents.
 * @returns {Promise<Array<{path: string, lines: string[]}>>} Documents split into lines.
 */
async function readSharedMarkdown() {
  const paths = [...sharedRootFiles];
  const collect = async (directory) => {
    for (const entry of await readdir(join(repositoryRoot, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await collect(path);
      else if (entry.name.endsWith(".md")) paths.push(path);
    }
  };
  for (const directory of sharedDirectories) await collect(directory);
  return Promise.all(
    paths.sort().map(async (path) => ({
      path,
      lines: (await readFile(join(repositoryRoot, path), "utf8")).split(/\r?\n/),
    })),
  );
}

/**
 * Lists `path:line` locations of shared Markdown lines accepted by a predicate.
 * @param {(line: string, previous: string) => boolean} matches - Line predicate.
 * @returns {Promise<string[]>} Matching locations.
 */
export async function sharedLocations(matches) {
  return (await readSharedMarkdown()).flatMap(({ path, lines }) =>
    lines.flatMap((line, index) =>
      matches(line, lines[index - 1] ?? "") ? [`${path}:${index + 1}`] : [],
    ),
  );
}

/**
 * Reads the shared rule for choosing the CLI entry point.
 * @returns {Promise<string>} Text of the CLI entry points section.
 */
export async function readEntryPointGuidance() {
  const text = await readFile(join(repositoryRoot, "docs/grait-development.md"), "utf8");
  const section = text.split(/^## /m).find((part) => part.startsWith("CLI entry points\n"));
  assert.ok(section, "docs/grait-development.md must keep the CLI entry points section");
  return section;
}

/**
 * Runs the repository check in a disposable copy that contains extra documents.
 * @param {import("node:test").TestContext} t - Test context used for cleanup.
 * @param {Object.<string, string[]>} documents - Lines of each added document by repository path.
 * @returns {Promise<import("node:child_process").SpawnSyncReturns<string>>} Check result.
 */
export async function runCheckWithDocuments(t, documents) {
  const copy = await mkdtemp(join(tmpdir(), "grait-cli-form-check-"));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(repositoryRoot, copy, {
    recursive: true,
    filter: (source) => {
      const top = relative(repositoryRoot, source).split(/[\\/]/)[0];
      return top !== "node_modules" && top !== ".git";
    },
  });
  await symlink(join(repositoryRoot, "node_modules"), join(copy, "node_modules"), "dir");
  await writeFiles(copy, documents);
  return spawnSync(process.execPath, ["scripts/check.mjs"], {
    cwd: copy,
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_PATH: "", GITHUB_EVENT_NAME: "" },
  });
}

/**
 * Generates the native role definitions from the repository's shared sources.
 * @returns {Promise<Array<[string, string]>>} Role definition paths and contents.
 */
export async function generateRoleDefinitions() {
  const definitions = [...(await generateHarnessFiles(repositoryRoot))].filter(([path]) =>
    roleDefinitionPattern.test(path),
  );
  assert.ok(definitions.length, "the generator must produce role definitions");
  return definitions;
}
