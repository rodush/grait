import { workflowRoles } from "./role-profiles.mjs";
import { DEFAULT_REASONING, HARNESS, WORKFLOW_ROLES } from "./constants.mjs";
import { roleName } from "./naming.mjs";

// CLI arguments are kept separate from GitHub publishing credentials and from
// native permission controls. No engine receives automatic approval-bypass flags.
/**
 * Builds the arguments used to invoke the selected harness.
 * @param {"codex"|"claude"|"copilot"} harness Native harness identifier.
 * @param {{prompt: string, role: string=, profile: object=, reasoning: string=}} options Harness prompt and role settings.
 * @returns {string[]} Command-line arguments for the harness process.
 */
export function harnessArguments(
  harness,
  { prompt, role, profile = {}, reasoning = DEFAULT_REASONING },
) {
  if (typeof prompt !== "string" || !prompt.trim())
    throw new Error("A native harness prompt is required");
  if (role && !workflowRoles.includes(role)) throw new Error("Unknown native role");
  const effort = profile.reasoning || reasoning;
  const model =
    profile.model && !(harness === HARNESS.CLAUDE && profile.model === "inherit")
      ? ["--model", profile.model]
      : [];
  if (harness === HARNESS.CODEX)
    return [
      ...(profile.reasoning
        ? ["-c", `model_reasoning_effort=${JSON.stringify(profile.reasoning)}`]
        : []),
      ...model,
      prompt,
    ];
  if (harness === HARNESS.CLAUDE)
    return [...(role ? ["--agent", roleName(role)] : []), "--effort", effort, ...model, prompt];
  if (harness === HARNESS.COPILOT) {
    if (profile.model?.includes("/"))
      throw new Error("Choose a Copilot-served model, not a provider-qualified BYOK model");
    return [
      "--agent",
      roleName(role || WORKFLOW_ROLES.ORCHESTRATOR),
      "--effort",
      effort,
      "--model",
      profile.model || "auto",
      "--interactive",
      prompt,
    ];
  }
  throw new Error("Unsupported native harness");
}
