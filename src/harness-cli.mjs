import { runHarnessInfo } from "./harness-info.mjs";
import { runHarnessSwitch } from "./harness-switch.mjs";
import { CLI_COMMANDS, HARNESS_SUBCOMMANDS } from "../scripts/lib/constants.mjs";

/**
 * Dispatches `grait harness` to its subcommand.
 * @param {object} options - Command inputs.
 * @param {string[]} options.args - Arguments after `grait harness`.
 * @param {string} options.cwd - Selected working directory.
 * @param {string} options.version - Running package version.
 * @returns {Promise<number>} The command exit code.
 */
export async function runHarness({ args, cwd, version }) {
  const [subcommand, ...rest] = args;
  if (subcommand === HARNESS_SUBCOMMANDS.INFO) return runHarnessInfo({ args: rest, cwd });
  if (subcommand === HARNESS_SUBCOMMANDS.SWITCH)
    return runHarnessSwitch({ args: rest, cwd, version });
  if (["--help", "-h"].includes(subcommand)) {
    console.log(
      `grait ${CLI_COMMANDS.HARNESS} COMMAND\n  ${HARNESS_SUBCOMMANDS.INFO}     Show the selected harness, readiness, role profiles, and managed paths\n  ${HARNESS_SUBCOMMANDS.SWITCH}   Switch the installed harness to codex, claude, or copilot`,
    );
    return 0;
  }
  throw new Error(
    `Choose grait ${CLI_COMMANDS.HARNESS} ${HARNESS_SUBCOMMANDS.INFO} or grait ${CLI_COMMANDS.HARNESS} ${HARNESS_SUBCOMMANDS.SWITCH}`,
  );
}
