import { execFileSync } from "node:child_process";

/**
 * Runs Git in a directory and returns its trimmed standard output.
 * @param {string} cwd - Working directory of the Git command.
 * @param {...string} args - Git arguments.
 * @returns {string} Trimmed standard output.
 */
export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
