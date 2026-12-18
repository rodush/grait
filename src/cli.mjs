#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { isEntrypoint } from "../scripts/lib/entrypoint.mjs";
import { orchestratorMain } from "../scripts/orchestrator.mjs";
import { githubMain } from "../scripts/github.mjs";
import { runNodeSuite } from "../scripts/adapters/node-suite.mjs";
import reporter from "../scripts/adapters/node-test-reporter.mjs";
import { runRuntime } from "./runtime.mjs";
import { runInstallation } from "./installation-cli.mjs";
import { installGlobal } from "./installation-revision.mjs";
import { setupError, setupWarning } from "../scripts/lib/bootstrap.mjs";
import { runUpgrade } from "./upgrade.mjs";
import { runHarness } from "./harness-cli.mjs";
import { runMigration } from "./migration.mjs";
import { updateNotice } from "../scripts/lib/update-notice.mjs";
import { validateInstallation } from "./installation-record.mjs";
import { verifyInstallationMerge } from "./installation-merge.mjs";
import { bootstrapMain } from "../scripts/bootstrap.mjs";
import { activateMain } from "../scripts/activate.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  EXIT_CODES,
  INTERNAL_FLAGS,
  REPOSITORY_FILES,
  SETUP_ERROR_CODES,
} from "../scripts/lib/constants.mjs";

export { verifyCommits } from "../scripts/lib/verification.mjs";
export { generateProjectArtifacts } from "./project-policy.mjs";
export default reporter;

const version =
  typeof GRAIT_VERSION === "string"
    ? GRAIT_VERSION
    : JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** Pending update notice lookup, started once the target directory is known. */
let pendingUpdateNotice = Promise.resolve(null);

/**
 * Runs the command-line entry point and reports failures.
 * @param {string[]} [args=process.argv.slice(2)] - Command-line arguments to dispatch.
 * @returns {Promise<*>} The delegated command result, or undefined for help and version output.
 */
async function main(args = process.argv.slice(2)) {
  if (args[0] === INTERNAL_FLAGS.NODE_ADAPTER) return runNodeSuite(args.slice(1));
  if (args[0] === INTERNAL_FLAGS.RUNTIME) {
    const [, command, ...options] = args;
    if (command === CLI_COMMANDS.BOOTSTRAP) return bootstrapMain(options);
    if (command === CLI_COMMANDS.ACTIVATE)
      return activateMain(options, {
        readInstalled: validateInstallation,
        verifyMerge: verifyInstallationMerge,
        workflow: REPOSITORY_FILES.INSTALLER_WORKFLOW,
      });
    process.argv = [process.execPath, process.argv[1], ...options];
    if (command === CLI_COMMANDS.ORCHESTRATOR) return orchestratorMain();
    if (command === CLI_COMMANDS.GITHUB) return githubMain();
    throw new Error("Unknown internal runtime command");
  }
  let cwd = process.cwd();
  const cwdOption = `--${CLI_OPTIONS.CWD}`;
  if (args[0] === cwdOption) {
    if (!args[1] || args[1].startsWith("-")) throw new Error("Provide --cwd PATH");
    cwd = args.splice(0, 2)[1];
  } else if (args[0]?.startsWith(`${cwdOption}=`)) {
    cwd = args.shift().slice(`${cwdOption}=`.length);
    if (!cwd) throw new Error("Provide --cwd PATH");
  }
  pendingUpdateNotice = updateNotice({ version, cwd });
  if (!args.length || (args.length === 1 && ["--help", "-h"].includes(args[0]))) {
    console.log(
      `GRAIT ${version}\n\nUsage: grait [--cwd PATH] COMMAND [OPTIONS]\n\nCommands:\n  install-global   Install the selected Git package into the global npm prefix\n  init             Preview and install a pinned GRAIT workflow\n  activate         Enable an installed workflow after human merge\n  validate         Validate installed project artifacts\n  upgrade          Preview and apply a pinned workflow upgrade\n  migrate          Migrate a configured GRAIT template repository\n  harness          Inspect or switch the installed harness\n  orchestrator     Coordinate the local Project workflow\n  github           Publish through the configured writer identity\n\nOptions:\n  --cwd PATH       Select a target Git repository or subdirectory\n  --help, -h       Show this help\n  --version, -v    Show the installed package version`,
    );
  } else if (args.length === 1 && ["--version", "-v"].includes(args[0])) {
    console.log(version);
  } else if (args[0] === CLI_COMMANDS.INSTALL_GLOBAL) {
    process.exitCode = await installGlobal({ args: args.slice(1), cwd });
  } else if ([CLI_COMMANDS.INIT, CLI_COMMANDS.ACTIVATE, CLI_COMMANDS.VALIDATE].includes(args[0])) {
    process.exitCode = await runInstallation({ command: args.shift(), args, cwd, version });
  } else if (args[0] === CLI_COMMANDS.UPGRADE) {
    process.exitCode = await runUpgrade({ args: args.slice(1), cwd, version });
  } else if (args[0] === CLI_COMMANDS.HARNESS) {
    process.exitCode = await runHarness({ args: args.slice(1), cwd, version });
  } else if (args[0] === CLI_COMMANDS.MIGRATE) {
    process.exitCode = await runMigration({ args: args.slice(1), cwd, version });
  } else if ([CLI_COMMANDS.ORCHESTRATOR, CLI_COMMANDS.GITHUB].includes(args[0])) {
    process.exitCode = await runRuntime({ command: args.shift(), args, cwd });
  } else throw new Error("Unknown command or option. Run grait --help for available commands.");
}

if (isEntrypoint(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    if (error.code === SETUP_ERROR_CODES.RULESET_SETUP_PENDING)
      setupWarning(error.message, process.stderr);
    else setupError(error.message);
    process.exitCode =
      error.code === SETUP_ERROR_CODES.SETUP_INTERRUPTED
        ? EXIT_CODES.INTERRUPTED
        : error.code === SETUP_ERROR_CODES.RULESET_SETUP_PENDING
          ? EXIT_CODES.SETUP_PENDING
          : EXIT_CODES.FAILURE;
  }
  const notice = await pendingUpdateNotice;
  if (notice) process.stderr.write(`\n${notice}\n`);
}
