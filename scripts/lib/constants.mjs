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

/** Separator between the npm scope and the bare name in a scoped package name. */
const PACKAGE_SCOPE_SEPARATOR = "/";

/** npm scope of the published package, derived from `PACKAGE_NAME`. */
export const PACKAGE_SCOPE = PACKAGE_NAME.slice(0, PACKAGE_NAME.indexOf(PACKAGE_SCOPE_SEPARATOR));

/** Unscoped package name, which is also the installed `grait` executable name. */
export const PACKAGE_BASENAME = PACKAGE_NAME.slice(
  PACKAGE_NAME.indexOf(PACKAGE_SCOPE_SEPARATOR) + PACKAGE_SCOPE_SEPARATOR.length,
);

/** Package-relative path of the bundled `grait` command-line entry point. */
export const PACKAGE_ENTRY = "dist/cli.mjs";

/** npm registries that publish GRAIT. */
export const NPM_REGISTRIES = Object.freeze({
  PUBLIC: "https://registry.npmjs.org",
  GITHUB_PACKAGES: "https://npm.pkg.github.com",
});

/** npm command-line flags that enforce GRAIT's install policy and transport choices. */
export const NPM_FLAGS = Object.freeze({
  IGNORE_SCRIPTS: "--ignore-scripts",
  NO_AUDIT: "--no-audit",
  NO_FUND: "--no-fund",
  NO_PACKAGE_LOCK: "--no-package-lock",
  PREFER_ONLINE: "--prefer-online",
  PREFIX: "--prefix",
  ALLOW_GIT_ROOT: "--allow-git=root",
  NO_GLOBAL: "--no-global",
  JSON: "--json",
  REGISTRY: "--registry",
  SCOPED_REGISTRY: `--${PACKAGE_SCOPE}:registry`,
});

/** Repository-relative record of the installed GRAIT release. */
export const INSTALLATION_FILE = ".grait/installation.json";

/** Base URL of the GitHub web interface and HTTPS Git remotes. */
export const GITHUB_URL = "https://github.com";

/** GitHub REST API endpoint, media type, and pinned API version. */
export const GITHUB_API = Object.freeze({
  URL: "https://api.github.com",
  MEDIA_TYPE: "application/vnd.github+json",
  VERSION: "2026-03-10",
});

/** Pull request review states that GitHub records. */
export const REVIEW_STATES = Object.freeze({
  APPROVED: "APPROVED",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  COMMENTED: "COMMENTED",
  DISMISSED: "DISMISSED",
  PENDING: "PENDING",
});

/** Verdicts that review metadata records; each maps to one GitHub review state. */
export const REVIEW_VERDICTS = Object.freeze({
  APPROVE: "APPROVE",
  REQUEST_CHANGES: "REQUEST_CHANGES",
  COMMENT: "COMMENT",
});

/** GitHub review state that each review verdict records. */
export const REVIEW_VERDICT_STATES = Object.freeze({
  [REVIEW_VERDICTS.APPROVE]: REVIEW_STATES.APPROVED,
  [REVIEW_VERDICTS.REQUEST_CHANGES]: REVIEW_STATES.CHANGES_REQUESTED,
  [REVIEW_VERDICTS.COMMENT]: REVIEW_STATES.COMMENTED,
});

/** Pull request, issue, check run, workflow run, and commit status states that GitHub reports. */
export const GITHUB_STATES = Object.freeze({
  OPEN: "open",
  CLOSED: "closed",
  COMPLETED: "completed",
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "error",
});

/** Repository permission levels that grant write access. */
export const WRITE_PERMISSIONS = Object.freeze(["admin", "maintain", "write"]);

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

/** Harness selected when neither the user nor existing configuration chooses one. */
export const DEFAULT_HARNESS = HARNESS.CODEX;

/** Supported harnesses as an English choice list, such as "a, b, or c". */
export const HARNESS_CHOICES = `${SUPPORTED_HARNESSES.slice(0, -1).join(", ")}, or ${SUPPORTED_HARNESSES.at(-1)}`;

/** Reasoning effort levels that every supported harness accepts. */
export const REASONING_EFFORTS = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  XHIGH: "xhigh",
  MAX: "max",
});

/** Reasoning effort levels shared by every harness, in ascending order. */
export const SHARED_REASONING_EFFORTS = Object.freeze(Object.values(REASONING_EFFORTS));

/** Orchestrator reasoning effort when the configuration sets none. */
export const DEFAULT_REASONING = REASONING_EFFORTS.MEDIUM;

/** Reasoning effort of the review role when its profile sets none. */
export const DEFAULT_REVIEW_REASONING = REASONING_EFFORTS.HIGH;

/** Repository-relative native skill directory of each harness. */
export const SKILL_ROOTS = Object.freeze({
  [HARNESS.CODEX]: ".agents/skills",
  [HARNESS.CLAUDE]: ".claude/skills",
  [HARNESS.COPILOT]: ".github/skills",
});

/** Repository-relative native agent directory of each harness. */
export const AGENT_ROOTS = Object.freeze({
  [HARNESS.CODEX]: ".codex/agents",
  [HARNESS.CLAUDE]: ".claude/agents",
  [HARNESS.COPILOT]: ".github/agents",
});

/** Repository-relative files that GRAIT installs, generates, or reads. */
export const REPOSITORY_FILES = Object.freeze({
  CODEOWNERS: ".github/CODEOWNERS",
  ROOT_CODEOWNERS: "CODEOWNERS",
  DOCS_CODEOWNERS: "docs/CODEOWNERS",
  WORKFLOWS_DIRECTORY: ".github/workflows",
  CI_WORKFLOW: "ci.yml",
  CLI_SOURCE: "src/cli.mjs",
  CODEX_CONFIG: ".codex/config.toml",
  COPILOT_INSTRUCTIONS: ".github/copilot-instructions.md",
  AGENTS_INSTRUCTIONS: "AGENTS.md",
  CLAUDE_INSTRUCTIONS: "CLAUDE.md",
  CODEX_TEMPLATE: "config/codex.toml",
  AGENT_DEFINITIONS: "automation/agents.json",
  SHARED_POLICY: "automation/policy/shared.md",
  INSTALLER_WORKFLOW: "grait.yml",
});

/** Repository-relative path of the installed GRAIT workflow. */
export const INSTALLER_WORKFLOW_PATH = `${REPOSITORY_FILES.WORKFLOWS_DIRECTORY}/${REPOSITORY_FILES.INSTALLER_WORKFLOW}`;

/** CODEOWNERS content installed when the repository has no ownership file. */
export const DEFAULT_CODEOWNERS = "# Human ownership is required for every change.\n";

/** Directory names of setup state and issue scratch space under the Git common directory. */
export const SETUP_DIRECTORIES = Object.freeze({
  SETUP_ROOT: "grait-setup",
  ISSUE_SCRATCH: "issue-scratch",
});

/** Workflow roles that GRAIT generates skills and agents for. */
export const WORKFLOW_ROLES = Object.freeze({
  ORCHESTRATOR: "orchestrator",
  TRIAGE: "triage",
  TEST: "test",
  IMPLEMENT: "implement",
  REVIEW: "review",
  FIX: "fix",
});

/** Workflow roles that run as orchestrator-dispatched workers in an issue worktree. */
export const WORKER_ROLES = Object.freeze([
  WORKFLOW_ROLES.TEST,
  WORKFLOW_ROLES.IMPLEMENT,
  WORKFLOW_ROLES.FIX,
]);

/** Next-step actions that the orchestrator's review-loop decision and `next` task return. */
export const DECISION_ACTIONS = Object.freeze({
  FIX: "fix",
  RETHINK: "rethink",
  REVIEW: "review",
  PAUSE: "pause",
  HUMAN_MERGE: "human-merge",
  WAIT_CI: "wait-ci",
});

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
 * Values of the RULESET_ENFORCEMENT repository variable and activation checkpoints. `ACTIVE` is also
 * the enforcement value of an active GitHub ruleset.
 */
export const RULESET_ENFORCEMENT_STATES = Object.freeze({
  PENDING: "pending",
  STAGED: "staged",
  ACTIVE: "active",
  UNENFORCED: "unenforced",
});

/** Values of the AUTOMATION_ENABLED repository variable. */
export const AUTOMATION_ENABLED_VALUES = Object.freeze({
  TRUE: "true",
  FALSE: "false",
});

/** Values of the PROJECT_SETUP_STATUS repository variable during Project creation. */
export const PROJECT_SETUP_STATES = Object.freeze({
  CREATING: "creating",
  CREATED: "created",
  INITIALIZED: "initialized",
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
  REVISION: "revision",
  SHOW_DIFF: "show-diff",
  PLAN: "plan",
  YES: "yes",
  NO_BROWSER: "no-browser",
  HARNESS: "harness",
  WRITER_KEY: "writer-key",
  REVIEWER_KEY: "reviewer-key",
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
  SETUP_ROOT: "setup-root",
  CWD: "cwd",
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

/** Top-level `grait` commands. */
export const CLI_COMMANDS = Object.freeze({
  ORCHESTRATOR: "orchestrator",
  GITHUB: "github",
  BOOTSTRAP: "bootstrap",
  ACTIVATE: "activate",
  INIT: "init",
  VALIDATE: "validate",
  UPGRADE: "upgrade",
  MIGRATE: "migrate",
  INSTALL_GLOBAL: "install-global",
});

/** Internal `grait` entry-point flags that dispatch to a bundled runtime or test adapter, and the adapter arguments. */
export const INTERNAL_FLAGS = Object.freeze({
  RUNTIME: "--grait-internal-runtime",
  NODE_ADAPTER: "--grait-internal-node-adapter",
  LITERAL_FILES: "--literal-files",
});

/** Error codes that setup commands attach to resumable or interrupted failures. */
export const SETUP_ERROR_CODES = Object.freeze({
  RULESET_SETUP_PENDING: "RULESET_SETUP_PENDING",
  SETUP_INTERRUPTED: "SETUP_INTERRUPTED",
});

/** Process exit codes of setup commands. */
export const EXIT_CODES = Object.freeze({
  SUCCESS: 0,
  FAILURE: 1,
  SETUP_PENDING: 2,
  INTERRUPTED: 130,
});

/** Error messages that more than one GRAIT module reports. */
export const ERROR_MESSAGES = Object.freeze({
  REVIEW_ROUNDS_EXHAUSTED: "Ten review rounds exhausted",
  PLAN_OR_YES: "Choose either --plan or --yes",
  INVALID_PROJECT_NUMBER: "Invalid Project number",
  REPOSITORY_REQUIRED: "Provide --repo OWNER/REPOSITORY",
  REPOSITORY_MISMATCH: "This checkout is configured for another repository",
  ADMINISTRATOR_NOT_MAINTAINER: "Include the applying administrator among --maintainers",
  CONFIRMATION_REQUIRED:
    "Interactive confirmation is required; inspect --plan and use --yes to authorize it explicitly",
  SETUP_CANCELLED: "Setup cancelled before applying this step",
});

/** Failure kind that a test runner adapter reports for a failed assertion. */
export const ASSERTION_FAILURE_KIND = "assertion";

/** Test runner argument that the focused test file selection replaces. */
export const TEST_FILES_PLACEHOLDER = "{testFiles}";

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

/** Schema version of `workflow.config.json`. */
export const WORKFLOW_CONFIG_SCHEMA_VERSION = 2;

/** Schema version of the installation record. */
export const INSTALLATION_SCHEMA_VERSION = 1;

/** Version of the persisted setup state. */
export const SETUP_STATE_VERSION = 1;

/** Execution mode that every configuration and agent definition declares. */
export const EXECUTION_MODE = "local";

/** Review-loop limits that the workflow policy approves; configuration must match them. */
export const APPROVED_LIMITS = Object.freeze({
  MAX_IN_PROGRESS: 5,
  MAX_REVIEW_ROUNDS: 10,
  MAX_REPEATED_BLOCKING_REVIEWS: 3,
});

/** How the running GRAIT installation was obtained. */
export const PROVENANCE_KINDS = Object.freeze({
  GLOBAL: "global",
  NPM: "npm",
  REGISTRY: "registry",
});
