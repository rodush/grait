import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const COMMAND_TIMEOUT_MS = 15_000;
const IDENTITY_SUFFIX = / Test$/;

/**
 * Runs Git in a directory and returns its trimmed standard output. A failing command throws with
 * Git's standard error in the message.
 * @param {string} cwd - Working directory of the Git command.
 * @param {...string} args - Git arguments.
 * @returns {string} Trimmed standard output.
 */
export function runGitCommand(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * Runs Git with an explicit environment and a time limit, asserting success and surfacing standard error.
 * @param {string} cwd - Working directory of the Git command.
 * @param {object} env - Environment of the Git process.
 * @param {...string} args - Git arguments.
 * @returns {string} Trimmed standard output.
 */
export function runGitCommandWithEnvironment(cwd, env, ...args) {
  const result = spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/**
 * Sets a commit identity without signing, such as "Freshness Test" with freshness@example.test.
 * @param {string} directory - Repository directory.
 * @param {string} name - Identity name ending in " Test".
 */
export function configureGitIdentity(directory, name) {
  const email = `${name.replace(IDENTITY_SUFFIX, "").toLowerCase().replaceAll(" ", "-")}@example.test`;
  runGitCommand(directory, "config", "user.name", name);
  runGitCommand(directory, "config", "user.email", email);
  runGitCommand(directory, "config", "commit.gpgsign", "false");
}

/**
 * Writes a file, commits it, and returns the new commit.
 * @param {string} directory - Repository directory.
 * @param {string} path - File path relative to the repository.
 * @param {string} content - File content.
 * @returns {Promise<string>} The new HEAD revision.
 */
export async function commitFile(directory, path, content) {
  await mkdir(dirname(join(directory, path)), { recursive: true });
  await writeFile(join(directory, path), content);
  runGitCommand(directory, "add", "--", path);
  runGitCommand(directory, "commit", "-m", `Update ${path}`);
  return runGitCommand(directory, "rev-parse", "HEAD");
}
