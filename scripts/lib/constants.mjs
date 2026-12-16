/**
 * Project-wide static constants for GRAIT tooling.
 *
 * Values shared by more than one module under `scripts/` are defined here once and imported
 * where needed. User-tunable settings stay in `workflow.config.json` and are read through the
 * policy loader; values used by a single module are declared near the top of that module.
 */

/** Repository-relative workflow configuration file. */
export const WORKFLOW_CONFIG_FILE = "workflow.config.json";

/** GitHub repository that publishes GRAIT itself. */
export const SOURCE_REPOSITORY = "rodush/grait";

/** Default branch of the GRAIT source repository. */
export const SOURCE_DEFAULT_BRANCH = "main";

/** Package name that both registries publish GRAIT under. */
export const PACKAGE_NAME = "@rodush/grait";

/** Repository-relative record of the installed GRAIT release. */
export const INSTALLATION_FILE = ".grait/installation.json";

/** Base URL of the GitHub web interface and HTTPS Git remotes. */
export const GITHUB_URL = "https://github.com";

/** Git arguments that clear every configured credential helper. */
export const NO_CREDENTIAL_HELPERS = Object.freeze(["-c", "credential.helper="]);

/** Git arguments that authenticate HTTPS remotes through the GitHub CLI token. */
export const TOKEN_CREDENTIAL_HELPER = Object.freeze([
  "-c",
  "credential.helper=!gh auth git-credential",
]);

/** Supported AI agent harnesses; configured through the `engine` field. */
export const HARNESS = Object.freeze({
  CODEX: "codex",
  CLAUDE: "claude",
  COPILOT: "copilot",
});

/** Supported harnesses in their canonical `supportedEngines` configuration order. */
export const SUPPORTED_HARNESSES = Object.freeze([HARNESS.CODEX, HARNESS.CLAUDE, HARNESS.COPILOT]);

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

/**
 * Project and publishing-identity command-line option names (`--<name>`) that `setup` and
 * `bootstrap` accept and `setup` forwards to `bootstrap`. They are CLI option names only; setup
 * state does not persist values under these keys.
 */
export const SETUP_STATE_KEYS = Object.freeze({
  PROJECT_NUMBER: "project-number",
  WRITER_LOGIN: "writer-login",
  REVIEWER_LOGIN: "reviewer-login",
  PROJECT_OWNER: "project-owner",
  RELEASE_APP_ID: "release-app-id",
});

/** Other command-line option names shared by more than one GRAIT CLI command. */
export const CLI_OPTIONS = Object.freeze({
  HELP: "help",
  ISSUE: "issue",
  PR: "pr",
  FILE: "file",
  REPO: "repo",
  MAINTAINERS: "maintainers",
  APPLY: "apply",
  ACKNOWLEDGE_UNENFORCED_RULES: "acknowledge-unenforced-rules",
  STATUS_APP_ID: "status-app-id",
  WRITER_BOT_USER_ID: "writer-bot-user-id",
  REVIEWER_APP_ID: "reviewer-app-id",
  REVIEWER_BOT_USER_ID: "reviewer-bot-user-id",
});

/** GitHub commit status contexts published by GRAIT. */
export const STATUS_CHECKS = Object.freeze({
  AGENT_REVIEW: "Agent review",
});

/**
 * Body of a published review whose reviewer supplied no text. It is independent of the
 * `STATUS_CHECKS.AGENT_REVIEW` status context, although both currently read the same.
 */
export const DEFAULT_REVIEW_BODY = "Agent review";

/** Phases of the tester-first TDD state machine and its verification evidence. */
export const TDD_STAGES = Object.freeze({
  TESTS: "tests",
  RED: "red",
  IMPLEMENTATION: "implementation",
  GREEN: "green",
  REVIEW: "review",
});

/** Top-level `grait` commands that dispatch to task-based CLIs. */
export const CLI_COMMANDS = Object.freeze({
  ORCHESTRATOR: "orchestrator",
  GITHUB: "github",
});

/** Tasks of the `grait orchestrator` command, in their help order. */
export const ORCHESTRATOR_COMMANDS = Object.freeze({
  START: "start",
  READY: "ready",
  RESCOPE: "rescope",
  CLAIM: "claim",
  WORKTREE: "worktree",
  WORKER: "worker",
  VERIFY: "verify",
  HANDOFF: "handoff",
  NEXT: "next",
  READY_PR: "ready-pr",
  RESUME_REVIEW: "resume-review",
  REVIEW: "review",
  SYNC: "sync",
  STATUS: "status",
});

/** Tasks of the `grait github` command, in their help order. */
export const GITHUB_COMMANDS = Object.freeze({
  PUSH: "push",
  PR: "pr",
  CHECKS: "checks",
});

/** Marker that identifies the automation state comment on an issue. */
export const STATE_MARKER = "<!-- workflow-state:v1 -->";

/** Default Project-wide Ready limit when `maxReady` is not configured. */
export const DEFAULT_MAX_READY = 5;

/** Default and maximum `maxConcurrentWorkers` value. */
export const DEFAULT_MAX_CONCURRENT_WORKERS = 5;
