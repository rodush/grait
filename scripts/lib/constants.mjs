/**
 * Project-wide static constants for GRAIT tooling.
 *
 * Values shared by more than one module under `scripts/` are defined here once and imported
 * where needed. User-tunable settings stay in `workflow.config.json` and are read through the
 * policy loader; values used by a single module are declared near the top of that module.
 */

/** Repository-relative workflow configuration file. */
export const WORKFLOW_CONFIG_FILE = "workflow.config.json";

/** Supported agent harness engines. */
export const ENGINES = Object.freeze({
  CODEX: "codex",
  CLAUDE: "claude",
  COPILOT: "copilot",
});

/** Supported engines in their canonical configuration order. */
export const SUPPORTED_ENGINES = Object.freeze([ENGINES.CODEX, ENGINES.CLAUDE, ENGINES.COPILOT]);

/** TDD worker roles and GitHub publishing identity roles. */
export const ROLES = Object.freeze({
  TESTER: "tester",
  IMPLEMENTER: "implementer",
  REVIEWER: "reviewer",
  WRITER: "writer",
  RELEASE: "release",
});

/** Roles that own sequential stages of one issue's TDD handoff. */
export const TDD_ROLES = Object.freeze([ROLES.TESTER, ROLES.IMPLEMENTER]);

/** Distinct GitHub App identities that publish implementation and review work. */
export const PUBLISHING_IDENTITIES = Object.freeze([ROLES.WRITER, ROLES.REVIEWER]);

/** GitHub repository variables written by setup and read by the workflow. */
export const REPOSITORY_VARIABLES = Object.freeze({
  AUTOMATION_ENABLED: "AUTOMATION_ENABLED",
  RULESET_ENFORCEMENT: "RULESET_ENFORCEMENT",
  PROJECT_ID: "PROJECT_ID",
  PROJECT_SETUP_STATUS: "PROJECT_SETUP_STATUS",
  PROJECT_OWNER: "PROJECT_OWNER",
  PROJECT_NUMBER: "PROJECT_NUMBER",
  PROJECT_CREATED_ID: "PROJECT_CREATED_ID",
  RELEASE_APP_ID: "RELEASE_APP_ID",
  AUTOMATION_LOGIN: "AUTOMATION_LOGIN",
  REVIEW_LOGIN: "REVIEW_LOGIN",
});

/** Setup and bootstrap command-line options recorded in setup state. */
export const SETUP_STATE_KEYS = Object.freeze({
  PROJECT_NUMBER: "project-number",
  WRITER_LOGIN: "writer-login",
  REVIEWER_LOGIN: "reviewer-login",
  PROJECT_OWNER: "project-owner",
  RELEASE_APP_ID: "release-app-id",
});

/** GitHub commit status contexts published by GRAIT. */
export const STATUS_CHECKS = Object.freeze({
  AGENT_REVIEW: "Agent review",
});

/** Phases of the tester-first TDD state machine and its verification evidence. */
export const TDD_STAGES = Object.freeze({
  TESTS: "tests",
  RED: "red",
  IMPLEMENTATION: "implementation",
  GREEN: "green",
  REVIEW: "review",
});

/** Orchestrator CLI tasks referenced outside the command parser. */
export const ORCHESTRATOR_COMMANDS = Object.freeze({
  RESUME_REVIEW: "resume-review",
});

/** Marker that identifies the automation state comment on an issue. */
export const STATE_MARKER = "<!-- workflow-state:v1 -->";

/** Default Project-wide Ready limit when `maxReady` is not configured. */
export const DEFAULT_MAX_READY = 5;
