import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { packageResource, bundledRuntime, runtimeFile } from "../scripts/lib/runtime-resources.mjs";
import { CLI_COMMANDS, INTERNAL_FLAGS, REPOSITORY_FILES } from "../scripts/lib/constants.mjs";

const execute = promisify(execFile);

/**
 * Resolves the Git repository root for a runtime command.
 * @param {string} [cwd=process.cwd()] Directory from which to locate the repository.
 * @returns {Promise<string>} Absolute Git worktree root.
 */
export async function targetRoot(cwd = process.cwd()) {
  try {
    const { stdout } = await execute("git", ["rev-parse", "--show-toplevel"], {
      cwd: resolve(cwd),
      encoding: "utf8",
    });
    return stdout.trim();
  } catch {
    throw new Error("Choose a Git repository with --cwd PATH");
  }
}

/**
 * Runs the selected GRAIT operation in a child Node.js process.
 * @param {object} options Runtime operation and command-line inputs.
 * @param {"orchestrator"|"github"|"activate"} options.command Operation to run.
 * @param {string[]} [options.args=[]] Arguments forwarded to the operation.
 * @param {string} [options.cwd=process.cwd()] Directory used to resolve the target repository.
 * @returns {Promise<number>} Child process exit code.
 */
export async function runRuntime({ command, args = [], cwd = process.cwd() }) {
  if (![CLI_COMMANDS.ORCHESTRATOR, CLI_COMMANDS.GITHUB, CLI_COMMANDS.ACTIVATE].includes(command))
    throw new Error("Unknown runtime command");
  const root = args.includes("--help") ? resolve(cwd) : await targetRoot(cwd);
  return new Promise((resolveResult, reject) => {
    const invocation = bundledRuntime
      ? [runtimeFile, INTERNAL_FLAGS.RUNTIME, command, ...args]
      : command === CLI_COMMANDS.ACTIVATE
        ? [packageResource(REPOSITORY_FILES.CLI_SOURCE), INTERNAL_FLAGS.RUNTIME, command, ...args]
        : [packageResource(`scripts/${command}.mjs`), ...args];
    const child = spawn(process.execPath, invocation, {
      cwd: root,
      env: process.env,
      stdio: "inherit",
      shell: false,
    });
    child.on("error", () => reject(new Error(`Unable to start grait ${command}`)));
    child.on("close", (code, signal) => {
      if (signal) reject(new Error(`grait ${command} was interrupted`));
      else resolveResult(code ?? 1);
    });
  });
}
