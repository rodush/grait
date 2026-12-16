import { parseArgs } from "node:util";
import { readFile, writeFile, lstat } from "node:fs/promises";
import { command, confirm, withoutCredentials, requireSubscription } from "./lib/setup-process.mjs";
import { SetupState } from "./lib/setup-state.mjs";
import { GitHub } from "./lib/github.mjs";
import {
  assertPublishingBindings,
  assertSetupPublishingBindings,
  humanToken,
  preparePublishingApps,
  publishingVariableMap,
  verifyPublishingIdentity,
} from "./lib/local-auth.mjs";
import { githubRequest } from "./lib/setup-apps.mjs";
import {
  AGENT_ROOTS,
  AUTOMATION_ENABLED_VALUES,
  CLI_OPTIONS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_REASONING,
  ERROR_MESSAGES,
  EXECUTION_MODE,
  EXIT_CODES,
  HARNESS,
  NO_CREDENTIAL_HELPERS,
  NPM_FLAGS,
  PUBLISHING_IDENTITIES,
  REPOSITORY_FILES,
  REPOSITORY_VARIABLES,
  ROLES,
  SETUP_STATE_KEYS,
  SKILL_ROOTS,
  SUPPORTED_HARNESSES,
  TOKEN_CREDENTIAL_HELPER,
  WORKFLOW_CONFIG_FILE,
  WORKFLOW_CONFIG_SCHEMA_VERSION,
} from "./lib/constants.mjs";
import { repositoryCloneUrl } from "./lib/naming.mjs";

/** Command-line options that only `setup` accepts. */
const SETUP_OPTIONS = Object.freeze({
  ACTIVATE: "activate",
  PUBLISH: "publish",
});

/** Git arguments that authenticate pushes with the `GH_TOKEN` of the publishing identity. */
const TOKEN_PUSH_ARGUMENTS = Object.freeze([...NO_CREDENTIAL_HELPERS, ...TOKEN_CREDENTIAL_HELPER]);

/**
 * Loads publishing variables from the target repository.
 * @param {string} repo Repository name in owner/name form.
 * @param {string} token GitHub API token.
 * @returns {Promise<Map<string, string>>} Publishing variables keyed by name.
 */
async function repositoryPublishingVariables(repo, token) {
  return publishingVariableMap(
    await new GitHub(token).list(`repos/${repo}/actions/variables`, "variables"),
  );
}

/**
 * Publishes the prepared workflow configuration.
 * @param {string} repo Repository name in owner/name form.
 * @param {object} repository GitHub repository metadata.
 * @param {object} store Persisted setup state.
 * @param {string} operatorToken Human operator token for repository configuration.
 * @returns {Promise<void>}
 */
async function publishConfiguration(repo, repository, store, operatorToken) {
  const saved = store.state.configuration;
  const branch = (await command("git", ["branch", "--show-current"])).stdout.trim();
  const head = (await command("git", ["rev-parse", "HEAD"])).stdout.trim();
  if (
    !saved ||
    saved.branch !== branch ||
    saved.head !== head ||
    branch === repository.default_branch ||
    (await command("git", ["status", "--porcelain"])).stdout.trim()
  )
    throw new Error(
      "Publish recovery requires the clean, exact configuration branch/head recorded by setup",
    );
  const variables = await repositoryPublishingVariables(repo, operatorToken);
  assertPublishingBindings(variables, store.state.apps);
  const { token } = await verifyPublishingIdentity(store.state.apps.writer, {
    repo,
    role: ROLES.WRITER,
  });
  const env = { ...withoutCredentials(), GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0" };
  const pushed = await command(
    "git",
    [...TOKEN_PUSH_ARGUMENTS, "push", "--set-upstream", repositoryCloneUrl(repo), branch],
    { allowFailure: true, env },
  );
  if (pushed.code !== 0)
    throw new Error(
      `Configuration is committed on ${branch}. Resolve connectivity/installation access, then rerun npm run setup -- --publish; provisioning will not repeat`,
    );
  const existing = await githubRequest(
    `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`,
    { token },
  );
  if (existing.length > 1) throw new Error("Multiple configuration PRs need human reconciliation");
  const pr =
    existing[0] ||
    (await githubRequest(`repos/${repo}/pulls`, {
      method: "POST",
      token,
      body: {
        base: repository.default_branch,
        head: branch,
        title: "chore: configure local GRAIT harness",
        body: "Configure subscription-backed agents on the user's host, separate GitHub publishing identities, and the Project board. Local configuration, formatting, and Markdown checks passed. A human must review and merge; then run npm run setup -- --activate on the updated default branch.",
      },
    }));
  store.state.configuration.pr = pr.number;
  await store.save();
  console.log(`Configuration PR: ${pr.html_url}`);
}

/**
 * Requires the configuration path to be a regular file.
 * @returns {Promise<void>}
 * @throws {Error} If workflow.config.json is missing or is not a regular file.
 */
async function requireRegularConfig() {
  const info = await lstat(WORKFLOW_CONFIG_FILE);
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error("workflow.config.json must be a regular file, not a symbolic link");
}

/**
 * Requires a valid setup workspace before continuing.
 * @returns {Promise<void>}
 * @throws {Error} If the repository worktree or tracked configuration is invalid.
 */
async function requireSetupWorkspace() {
  const { stdout } = await command("git", [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  // NUL-delimited porcelain preserves spaces, newlines, and the first status column.
  // Reject rename/copy records immediately, including their second pathname record.
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const status = record.slice(0, 2);
    if (
      record[2] !== " " ||
      record.slice(3) !== WORKFLOW_CONFIG_FILE ||
      !/^[ M]{2}$/.test(status) ||
      !status.includes("M")
    )
      throw new Error(
        "Only tracked workflow.config.json edits may be included in setup. Commit or preserve all other changes first; the wizard prepares a focused configuration commit",
      );
  }
  const index = await command("git", ["ls-files", "--stage", "-z", "--", WORKFLOW_CONFIG_FILE]);
  if (!/^100(?:644|755) [a-f0-9]+ 0\tworkflow\.config\.json\0$/.test(index.stdout))
    throw new Error("Setup requires a tracked regular workflow.config.json file without conflicts");
  await requireRegularConfig();
}

/**
 * Runs the command-line entry point and reports failures.
 * @returns {Promise<void>} Resolves after setup completes or reports a failure.
 */
async function main() {
  const { values } = parseArgs({
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean" },
      [CLI_OPTIONS.PLAN]: { type: "boolean" },
      [CLI_OPTIONS.YES]: { type: "boolean" },
      [CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]: { type: "boolean" },
      [CLI_OPTIONS.NO_BROWSER]: { type: "boolean" },
      [SETUP_OPTIONS.ACTIVATE]: { type: "boolean" },
      [SETUP_OPTIONS.PUBLISH]: { type: "boolean" },
      [CLI_OPTIONS.REPO]: { type: "string" },
      [CLI_OPTIONS.HARNESS]: { type: "string" },
      [CLI_OPTIONS.MAINTAINERS]: { type: "string" },
      [SETUP_STATE_KEYS.PROJECT_OWNER]: { type: "string" },
      [SETUP_STATE_KEYS.PROJECT_NUMBER]: { type: "string" },
      [CLI_OPTIONS.WRITER_KEY]: { type: "string" },
      [CLI_OPTIONS.REVIEWER_KEY]: { type: "string" },
    },
  });
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      "GRAIT local setup\n\nnpm run setup -- [--plan] [--repo OWNER/REPO] [--harness codex|claude|copilot]\n  --yes              Accept the displayed configuration plan\n  --acknowledge-unenforced-rules   Explicitly continue if GitHub rulesets cannot be configured\n  --no-browser       Print approval URLs (forward the localhost callback port over SSH)\n  --project-owner LOGIN --project-number NUMBER   Bind an existing Project\n  --maintainers LOGIN,LOGIN   Human code owners (default: signed-in GitHub user)\n  --writer-key PATH --reviewer-key PATH   Import private keys for existing Apps\n  --publish          Retry only the saved configuration push/PR after a failure\n  --activate         Activate after human merge and successful default-branch CI\n\nAll AI runs in your native harness using its own login. No provider API keys are requested. See docs/installation.md.",
    );
    return;
  }
  await requireRegularConfig();
  const originalConfigText = await readFile(WORKFLOW_CONFIG_FILE, "utf8");
  const config = JSON.parse(originalConfigText);
  const repo =
    values[CLI_OPTIONS.REPO] ||
    config.controllerRepository ||
    JSON.parse((await command("gh", ["repo", "view", "--json", "nameWithOwner"])).stdout)
      .nameWithOwner;
  const harness = values[CLI_OPTIONS.HARNESS] || config.engine;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) throw new Error("Provide --repo OWNER/REPO");
  if (!SUPPORTED_HARNESSES.includes(harness))
    throw new Error("Choose --harness codex, --harness claude, or --harness copilot");
  if (
    config.controllerRepository &&
    config.controllerRepository.toLowerCase() !== repo.toLowerCase()
  )
    throw new Error(ERROR_MESSAGES.REPOSITORY_MISMATCH);
  if (
    values[SETUP_STATE_KEYS.PROJECT_NUMBER] &&
    !/^[1-9]\d*$/.test(values[SETUP_STATE_KEYS.PROJECT_NUMBER])
  )
    throw new Error(ERROR_MESSAGES.INVALID_PROJECT_NUMBER);
  let defaultMaintainers = config.humanOperators || [];
  if (!values[CLI_OPTIONS.REPO] && !defaultMaintainers.length)
    defaultMaintainers = [JSON.parse((await command("gh", ["api", "user"])).stdout).login];
  const plan = {
    repository: repo,
    execution: EXECUTION_MODE,
    harness,
    authentication: "native harness subscription",
    identities: [...PUBLISHING_IDENTITIES],
    maintainers: values[CLI_OPTIONS.MAINTAINERS]
      ? values[CLI_OPTIONS.MAINTAINERS].split(",")
      : defaultMaintainers.length
        ? defaultMaintainers
        : ["signed-in GitHub user"],
    project: values[SETUP_STATE_KEYS.PROJECT_NUMBER] || "reuse recorded Project or create one",
    projectOwner: values[SETUP_STATE_KEYS.PROJECT_OWNER] || repo.split("/")[0],
    maxConcurrentWorkers: config.maxConcurrentWorkers || DEFAULT_MAX_CONCURRENT_WORKERS,
    providerApiKeys: false,
    activate: Boolean(values[SETUP_OPTIONS.ACTIVATE]),
    acknowledgeUnenforcedRules: Boolean(values[CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]),
  };
  console.log(JSON.stringify(plan, null, 2));
  if (values[CLI_OPTIONS.PLAN]) return;
  if (values[SETUP_OPTIONS.ACTIVATE]) {
    await command(
      process.execPath,
      [
        "scripts/activate.mjs",
        ...(values[CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]
          ? [`--${CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES}`]
          : []),
      ],
      { interactive: true },
    );
    return;
  }
  if (values[SETUP_OPTIONS.PUBLISH]) {
    const token = await humanToken();
    const actor = await githubRequest("user", { token });
    const repository = await githubRequest(`repos/${repo}`, { token });
    if (
      actor.type !== "User" ||
      !repository.permissions?.admin ||
      !config.humanOperators.some((login) => login.toLowerCase() === actor.login.toLowerCase())
    )
      throw new Error("Publish recovery requires the configured human administrator");
    const { directory, state } = await SetupState.read(repo);
    const store = new SetupState(directory, state);
    await store.acquire();
    try {
      await publishConfiguration(repo, repository, store, token);
    } finally {
      await store.release();
    }
    return;
  }
  await requireSetupWorkspace();
  const initialBranch = (await command("git", ["branch", "--show-current"])).stdout.trim();
  const initialHead = (await command("git", ["rev-parse", "HEAD"])).stdout.trim();
  if (!initialBranch)
    throw new Error(
      "Create an integration branch before setup; detached checkouts cannot publish configuration",
    );
  await confirm(
    "Apply this plan and prepare a configuration PR? GitHub App approvals and native logins remain interactive.",
    values[CLI_OPTIONS.YES],
  );
  let token;
  try {
    token = await humanToken();
  } catch {
    await command("gh", ["auth", "login"], { interactive: true });
    token = await humanToken();
  }
  const operator = await githubRequest("user", { token });
  const repository = await githubRequest(`repos/${repo}`, { token });
  if (operator.type !== "User" || !repository.permissions?.admin)
    throw new Error(
      "An authorized human repository administrator must apply setup; prepare the integration branch and hand it to the owner (docs/installation.md)",
    );
  const maintainers =
    values[CLI_OPTIONS.MAINTAINERS] || config.humanOperators?.join(",") || operator.login;
  if (
    !maintainers
      .split(",")
      .some((login) => login.replace(/^@/, "").toLowerCase() === operator.login.toLowerCase())
  )
    throw new Error(ERROR_MESSAGES.ADMINISTRATOR_NOT_MAINTAINER);
  await requireSubscription(harness, { login: true });
  await command("npm", ["ci", NPM_FLAGS.IGNORE_SCRIPTS, NPM_FLAGS.NO_AUDIT, NPM_FLAGS.NO_FUND], {
    interactive: true,
    env: withoutCredentials(),
  });
  const { directory, state } = await SetupState.read(repo);
  const store = new SetupState(directory, state);
  await store.acquire();
  try {
    const publishedVariables = await repositoryPublishingVariables(repo, token);
    /**
     * Looks up an existing GitHub Actions repository variable.
     * @param {string} name Variable name.
     * @returns {string|undefined} Published value, if present.
     */
    const variable = (name) => publishedVariables.get(name);
    if (variable(REPOSITORY_VARIABLES.AUTOMATION_ENABLED) === AUTOMATION_ENABLED_VALUES.TRUE)
      throw new Error(
        "Pause the existing installation first: set AUTOMATION_ENABLED=false and stop any old hosted runs before upgrading",
      );
    assertSetupPublishingBindings(publishedVariables, store.state);
    await preparePublishingApps({
      repo,
      ownerType: repository.owner.type,
      store,
      token,
      variables: publishedVariables,
      keys: {
        writer: values[CLI_OPTIONS.WRITER_KEY],
        reviewer: values[CLI_OPTIONS.REVIEWER_KEY],
      },
      openBrowser: values[CLI_OPTIONS.NO_BROWSER]
        ? null
        : async (url) => {
            const opened = await command("gh", ["browse", url], { allowFailure: true });
            if (opened.code) console.log("Open the printed URL in your browser to continue.");
          },
    });
    config.engine = harness;
    config.schemaVersion = WORKFLOW_CONFIG_SCHEMA_VERSION;
    config.execution = EXECUTION_MODE;
    config.supportedEngines = [...SUPPORTED_HARNESSES];
    config.maxConcurrentWorkers ||= DEFAULT_MAX_CONCURRENT_WORKERS;
    config.orchestrator ||= { reasoning: DEFAULT_REASONING };
    for (const key of ["ghAwVersion", "ghAwActionsSha", "engineVersions", "budget"])
      delete config[key];
    if (config.tdd?.runner) delete config.tdd.runner.image;
    const preparedConfigText = `${JSON.stringify(config, null, 2)}\n`;
    await writeFile(WORKFLOW_CONFIG_FILE, preparedConfigText);
    const args = [
      "scripts/bootstrap.mjs",
      `--${CLI_OPTIONS.APPLY}`,
      `--${CLI_OPTIONS.REPO}`,
      repo,
      `--${CLI_OPTIONS.MAINTAINERS}`,
      maintainers,
      `--${SETUP_STATE_KEYS.WRITER_LOGIN}`,
      `${store.state.apps.writer.slug}[bot]`,
      `--${CLI_OPTIONS.STATUS_APP_ID}`,
      String(store.state.apps.writer.id),
      `--${CLI_OPTIONS.WRITER_BOT_USER_ID}`,
      String(store.state.apps.writer.botUserId),
      `--${CLI_OPTIONS.REVIEWER_APP_ID}`,
      String(store.state.apps.reviewer.id),
      `--${CLI_OPTIONS.REVIEWER_BOT_USER_ID}`,
      String(store.state.apps.reviewer.botUserId),
      `--${SETUP_STATE_KEYS.REVIEWER_LOGIN}`,
      `${store.state.apps.reviewer.slug}[bot]`,
    ];
    for (const option of [SETUP_STATE_KEYS.PROJECT_OWNER, SETUP_STATE_KEYS.PROJECT_NUMBER])
      if (values[option]) args.push(`--${option}`, values[option]);
    if (values[CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES])
      args.push(`--${CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES}`);
    const bootstrap = await command(process.execPath, args, {
      interactive: true,
      allowFailure: true,
    });
    if (bootstrap.code !== EXIT_CODES.SUCCESS) {
      // Before bootstrap completes, only setup's own config write needs undoing.
      // Never overwrite concurrent edits; App and Project checkpoints are preserved.
      if (
        bootstrap.code === EXIT_CODES.SETUP_PENDING &&
        (await readFile(WORKFLOW_CONFIG_FILE, "utf8")) === preparedConfigText
      )
        await writeFile(WORKFLOW_CONFIG_FILE, originalConfigText);
      throw new Error(
        bootstrap.code === EXIT_CODES.SETUP_PENDING
          ? "Ruleset configuration is pending. Rerun this setup command after manual configuration, or add --acknowledge-unenforced-rules to explicitly continue without verified GitHub enforcement. Saved Apps and Project will be reused."
          : `Bootstrap command failed (exit ${bootstrap.code ?? "signal"}); resolve the reported step and rerun`,
      );
    }
    if (store.state.setupPublishingBindingsPending) {
      delete store.state.setupPublishingBindingsPending;
      await store.save();
    }
    await command("npm", ["exec", "--", "prettier", "--write", WORKFLOW_CONFIG_FILE], {
      interactive: true,
    });
    await command("npm", ["run", "harness:generate"], { interactive: true });
    await command("npm", ["run", "check"], { interactive: true });
    await command("npm", ["run", "format:check"], { interactive: true });
    await command("npm", ["run", "lint:md"], { interactive: true });
    const current = (await command("git", ["branch", "--show-current"])).stdout.trim();
    if (
      current !== initialBranch ||
      (await command("git", ["rev-parse", "HEAD"])).stdout.trim() !== initialHead
    )
      throw new Error(
        "The branch changed during setup; preserve the generated configuration and reconcile before publishing",
      );
    if (current === repository.default_branch)
      await command("git", ["switch", "-c", `chore/grait-setup-${Date.now()}`]);
    if (initialBranch !== repository.default_branch) {
      // A pre-existing integration may change workflow files. Only the human's
      // credential publishes those original commits; the writer App never gains
      // workflow-write permission. Its later push contains configuration only.
      const result = await command(
        "git",
        [
          ...TOKEN_PUSH_ARGUMENTS,
          "push",
          repositoryCloneUrl(repo),
          `${initialHead}:refs/heads/${initialBranch}`,
        ],
        {
          allowFailure: true,
          env: { ...withoutCredentials(), GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0" },
        },
      );
      if (result.code !== 0)
        throw new Error(
          "The administrator must publish the original integration branch first (including authorization for workflow-file changes). Preserve generated configuration, resolve GitHub access, and retry; no App workflow-write permission is required",
        );
    }
    await command("git", [
      "add",
      WORKFLOW_CONFIG_FILE,
      REPOSITORY_FILES.CODEOWNERS,
      SKILL_ROOTS[HARNESS.CODEX],
      SKILL_ROOTS[HARNESS.CLAUDE],
      AGENT_ROOTS[HARNESS.CLAUDE],
      SKILL_ROOTS[HARNESS.COPILOT],
      AGENT_ROOTS[HARNESS.COPILOT],
      REPOSITORY_FILES.COPILOT_INSTRUCTIONS,
    ]);
    await command("git", [
      "add",
      "--force",
      REPOSITORY_FILES.CODEX_CONFIG,
      AGENT_ROOTS[HARNESS.CODEX],
    ]);
    await command("git", ["commit", "-m", "chore: configure local GRAIT harness"]);
    const branch = (await command("git", ["branch", "--show-current"])).stdout.trim();
    store.state.configuration = {
      branch,
      head: (await command("git", ["rev-parse", "HEAD"])).stdout.trim(),
    };
    await store.save();
    await publishConfiguration(repo, repository, store, token);
    console.log(
      "Configuration PR prepared. After human merge and successful default-branch CI, update this checkout and run npm run setup -- --activate.",
    );
  } finally {
    await store.release();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
