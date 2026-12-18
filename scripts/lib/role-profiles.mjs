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

/** Final period of a message that the caller punctuates itself. */
const TRAILING_PERIOD = /\.$/;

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

/** Profile fields that a workflow role can override. */
const PROFILE_FIELDS = Object.freeze({ MODEL: "model", REASONING: "reasoning" });

/**
 * Requires a model identifier that the harness can select.
 * @param {"codex"|"claude"|"copilot"} engine Native harness identifier.
 * @param {*} value Candidate model, or null for the harness default.
 * @param {string} path Configuration path of the profile.
 * @returns {void}
 * @throws {Error} If the model is not a valid native identifier.
 */
function assertNativeModel(engine, value, path) {
  const modelPattern = engine === HARNESS.CLAUDE ? /^[\w][\w./:-]*(?:\[1m\])?$/ : /^[\w][\w./:-]*$/;
  if (
    value !== null &&
    (typeof value !== "string" ||
      !modelPattern.test(value) ||
      (engine === HARNESS.COPILOT && value.includes("/")))
  )
    throw new Error(`Invalid native model at ${path}.model`);
}

/**
 * Requires a reasoning effort that the harness accepts.
 * @param {"codex"|"claude"|"copilot"} engine Native harness identifier.
 * @param {*} value Candidate reasoning effort, or null for the harness default.
 * @param {string} path Configuration path of the profile.
 * @returns {void}
 * @throws {Error} If the effort is not accepted by the harness.
 */
function assertNativeReasoning(engine, value, path) {
  if (value !== null && !nativeEfforts[engine].includes(value))
    throw new Error(
      `Unsupported reasoning effort at ${path}.reasoning. Choose ${nativeEfforts[engine].join(", ")}.`,
    );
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
        if (field === PROFILE_FIELDS.MODEL) assertNativeModel(engine, value, path);
        else if (field === PROFILE_FIELDS.REASONING) assertNativeReasoning(engine, value, path);
        else throw new Error(`Unknown roleProfiles field: ${path}.${field}`);
      }
    }
  }
}

/**
 * Validates that every model and reasoning value carried over from the current configuration is usable by a harness.
 * @param {object} config Validated workflow configuration.
 * @param {"codex"|"claude"|"copilot"} engine Harness that will use the configuration.
 * @returns {void}
 * @throws {Error} If a carried-over profile names its path, the harness, and the accepted values.
 */
export function validateCarryOverProfiles(config, engine) {
  const profiles = {
    ...Object.fromEntries(
      Object.entries(config.tdd?.profiles ?? {}).map(([role, settings]) => [
        `tdd.profiles.${role}`,
        settings,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(config.roleProfiles?.[engine] ?? {}).map(([role, settings]) => [
        `roleProfiles.${engine}.${role}`,
        settings,
      ]),
    ),
    orchestrator: { reasoning: config.orchestrator?.reasoning },
  };
  for (const [path, settings] of Object.entries(profiles)) {
    for (const [field, assertNative] of [
      [PROFILE_FIELDS.MODEL, assertNativeModel],
      [PROFILE_FIELDS.REASONING, assertNativeReasoning],
    ]) {
      if (settings[field] === undefined) continue;
      try {
        assertNative(engine, settings[field], path);
      } catch (error) {
        throw new Error(
          `Cannot use ${path}.${field} (${JSON.stringify(settings[field])}) with the ${engine} harness. ${error.message.replace(TRAILING_PERIOD, "")}. Update workflow.config.json before switching.`,
        );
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
