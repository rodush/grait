import {
  DEFAULT_REASONING,
  DEFAULT_REVIEW_REASONING,
  HARNESS,
  ROLES,
  SHARED_REASONING_EFFORTS,
  WORKFLOW_ROLES,
} from "./constants.mjs";
export const workflowRoles = Object.values(WORKFLOW_ROLES);

const nativeEfforts = {
  codex: ["none", "minimal", ...SHARED_REASONING_EFFORTS, "ultra"],
  claude: SHARED_REASONING_EFFORTS,
  copilot: SHARED_REASONING_EFFORTS,
};
const nativeEffortKeys = {
  codex: "model_reasoning_effort",
  claude: "effort",
  copilot: "reasoningEffort",
};
const legacyRoles = { test: ROLES.TESTER, implement: ROLES.IMPLEMENTER, fix: ROLES.IMPLEMENTER };

/**
 * Extracts configured agent profile entries.
 * @param {*} value Candidate role profile object.
 * @param {string} path Configuration path for error messages.
 * @returns {Array.<Array>} Profile entries as pairs of a string key and its value.
 * @throws {Error} If the value is not a non-array object.
 */
function profileEntries(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${path} must be an object`);
  return Object.entries(value);
}

/**
 * Validates role-specific model and reasoning preferences.
 * @param {object} profiles Optional engine- and role-specific preferences.
 * @returns {void}
 * @throws {Error} If a profile contains an unsupported engine, role, field, model, or reasoning value.
 */
export function validateRoleProfiles(profiles) {
  if (profiles === undefined) return;
  for (const [engine, roles] of profileEntries(profiles, "roleProfiles")) {
    if (!Object.hasOwn(nativeEfforts, engine))
      throw new Error(`Unknown roleProfiles engine: ${engine}`);
    for (const [role, settings] of profileEntries(roles, `roleProfiles.${engine}`)) {
      const path = `roleProfiles.${engine}.${role}`;
      if (!workflowRoles.includes(role)) throw new Error(`Unknown roleProfiles role: ${path}`);
      for (const [field, value] of profileEntries(settings, path)) {
        if (field === "model") {
          const modelPattern =
            engine === HARNESS.CLAUDE ? /^[\w][\w./:-]*(?:\[1m\])?$/ : /^[\w][\w./:-]*$/;
          if (
            value !== null &&
            (typeof value !== "string" ||
              !modelPattern.test(value) ||
              (engine === HARNESS.COPILOT && value.includes("/")))
          )
            throw new Error(`Invalid native model at ${path}.model`);
        } else if (field === "reasoning") {
          if (value !== null && !nativeEfforts[engine].includes(value))
            throw new Error(
              `Unsupported reasoning effort at ${path}.reasoning. Choose ${nativeEfforts[engine].join(", ")}.`,
            );
        } else {
          throw new Error(`Unknown roleProfiles field: ${path}.${field}`);
        }
      }
    }
  }
}

/**
 * Resolves the configured profile for a workflow role.
 * @param {object} config Validated workflow configuration.
 * @param {"codex"|"claude"|"copilot"} engine Native harness identifier.
 * @param {string} role Workflow role.
 * @returns {{model: string|undefined, reasoning: string|undefined}} Effective role preferences.
 */
export function resolveRoleProfile(config, engine, role) {
  const selected = config.engine === engine;
  const override = selected ? config.roleProfiles?.[engine]?.[role] : undefined;
  const legacy = selected ? config.tdd?.profiles?.[legacyRoles[role]] : undefined;
  const orchestratorEffort = config.orchestrator?.reasoning ?? DEFAULT_REASONING;
  const defaultEffort =
    role === WORKFLOW_ROLES.REVIEW
      ? DEFAULT_REVIEW_REASONING
      : role === WORKFLOW_ROLES.ORCHESTRATOR || engine !== HARNESS.CODEX
        ? orchestratorEffort
        : undefined;
  return {
    model: override?.model ?? legacy?.model,
    reasoning: override?.reasoning ?? legacy?.reasoning ?? defaultEffort,
  };
}

/**
 * Extracts role configuration fields used by native harness adapters.
 * @param {"codex"|"claude"|"copilot"} engine Native harness identifier.
 * @param {{model: string=, reasoning: string=}} profile Resolved role preferences.
 * @returns {object} Native harness configuration fields.
 */
export function nativeRoleFields(engine, { model, reasoning }) {
  return {
    ...(model ? { model } : {}),
    ...(reasoning ? { [nativeEffortKeys[engine]]: reasoning } : {}),
  };
}
