import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_SCRATCH_PREFIX = "grait-test-";
const JSON_INDENT = 2;

/**
 * Creates a temporary directory that the test removes when it finishes.
 * @param {import("node:test").TestContext} t - Test context.
 * @param {string} [prefix] - Directory name prefix.
 * @returns {Promise<string>} The directory path.
 */
export async function createScratchDirectory(t, prefix = DEFAULT_SCRATCH_PREFIX) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Reads a JSON file, applies an edit, and writes it back.
 * @param {string} path - JSON file path.
 * @param {(value: object) => void} edit - Mutates the parsed value.
 * @returns {Promise<object>} The edited value.
 */
export async function editJson(path, edit) {
  const value = JSON.parse(await readFile(path, "utf8"));
  edit(value);
  await writeFile(path, `${JSON.stringify(value, null, JSON_INDENT)}\n`);
  return value;
}

/**
 * Sets the package version in the manifest and lock file of a directory.
 * @param {string} directory - Package directory.
 * @param {string} version - Version to record.
 * @param {object} [manifestFields] - Extra manifest fields to set.
 */
export async function setVersion(directory, version, manifestFields = {}) {
  await editJson(join(directory, "package.json"), (value) => {
    value.version = version;
    Object.assign(value, manifestFields);
  });
  await editJson(join(directory, "package-lock.json"), (value) => {
    value.version = version;
    value.packages[""].version = version;
  });
}
