import { command, requireSubscription, withoutCredentials } from "../scripts/lib/setup-process.mjs";

/** Exit status a shell reports for a command that is not installed. */
const COMMAND_NOT_FOUND_EXIT_CODE = 127;

/** Flag that makes every harness CLI print its version without signing in. */
const VERSION_FLAG = "--version";

/**
 * Checks whether the harness CLI can be started and whether its native login is usable.
 * @param {"codex"|"claude"|"copilot"} harness - Native harness to inspect.
 * @returns {Promise<{available: boolean, ready: boolean, detail: string}>} Availability, readiness, and an actionable explanation when not ready.
 */
export async function inspectHarnessCli(harness) {
  try {
    const { code } = await command(harness, [VERSION_FLAG], {
      allowFailure: true,
      env: withoutCredentials(),
    });
    if (code === COMMAND_NOT_FOUND_EXIT_CODE) throw new Error(`${harness} was not found on PATH`);
  } catch (error) {
    return { available: false, ready: false, detail: error.message };
  }
  try {
    await requireSubscription(harness);
  } catch (error) {
    return { available: true, ready: false, detail: error.message };
  }
  return { available: true, ready: true, detail: "" };
}

/**
 * Requires the harness CLI to be installed and signed in before an installation changes.
 * @param {"codex"|"claude"|"copilot"} harness - Native harness that must be usable.
 * @returns {Promise<void>} Resolves when the harness is available and signed in.
 * @throws {Error} When the CLI is missing or its login is not usable.
 */
export async function requireHarnessReady(harness) {
  const { available, ready, detail } = await inspectHarnessCli(harness);
  if (!ready)
    throw new Error(
      `The ${harness} harness is ${available ? "not ready" : "not available"}. ${detail}`,
    );
}
