import { setupQuestion } from "../scripts/lib/bootstrap.mjs";

/**
 * Obtains explicit confirmation for a setup step unless the operator supplied --yes.
 * @param {string} message Prompt explaining the setup step.
 * @param {boolean} [yes] Whether the operator supplied --yes.
 * @returns {Promise<void>} Resolves when the operator confirms the step.
 */
export async function confirmSetup(message, yes) {
  if (yes) return;
  if (!process.stdin.isTTY)
    throw new Error(
      "Interactive confirmation is required; inspect --plan and use --yes to authorize it explicitly",
    );
  const answer = await setupQuestion(message + " Type 'yes' or 'y' to continue, or 'no' to stop: ");
  if (!/^y(?:es)?$/i.test(answer?.trim() ?? ""))
    throw new Error("Setup cancelled before applying this step");
}
