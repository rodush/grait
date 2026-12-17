import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { SetupState } from "../scripts/lib/setup-state.mjs";
import { command, withoutCredentials, requireSubscription } from "../scripts/lib/setup-process.mjs";
import {
  assertSetupPublishingBindings,
  humanToken,
  preflightPublishingAppCredentials,
  preparePublishingApps,
  publishingVariableMap,
  publishingRoles,
} from "../scripts/lib/local-auth.mjs";
import { GitHub } from "../scripts/lib/github.mjs";
import { sameLogin } from "../scripts/lib/policy.mjs";
import { assertIntegrationBranch, githubLogin, verifyInitHarness } from "./init-context.mjs";
import { bundledRuntime, packageResource, runtimeFile } from "../scripts/lib/runtime-resources.mjs";
import {
  AUTOMATION_ENABLED_VALUES,
  CLI_COMMANDS,
  CLI_OPTIONS,
  EXIT_CODES,
  INTERNAL_FLAGS,
  PROJECT_SETUP_STATES,
  REPOSITORY_FILES,
  REPOSITORY_VARIABLES,
  SETUP_ERROR_CODES,
  SETUP_STATE_KEYS,
  WORKFLOW_CONFIG_FILE,
} from "../scripts/lib/constants.mjs";

/**
 * Creates the private staging directory used during installation.
 * @param {string} root - Target repository root.
 * @param {string} prefix - Temporary directory name prefix.
 * @returns {Promise<string>} The private directory path outside the target worktree.
 */
export async function privateStagingDirectory(root, prefix) {
  const base = await realpath(tmpdir());
  const pathFromRoot = relative(root, base);
  if (!isAbsolute(pathFromRoot) && pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`))
    throw new Error("Choose a temporary directory outside the target worktree");
  return mkdtemp(join(base, prefix));
}

/**
 * Resolves the installer state directory for the target project.
 * @param {object} options - Installer store inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.repo - Target owner/repository name.
 * @returns {Promise<SetupState>} The loaded setup state store.
 */
export async function installerStore({ root, repo }) {
  const { directory, state } = await SetupState.read(repo, root);
  return new SetupState(directory, state);
}

/**
 * Loads setup inputs needed to provision the target repository.
 * @param {string} repo - Target owner/repository name.
 * @returns {Promise<{api: GitHub, token: string, operator: object, repository: object}>} Authenticated setup context.
 */
async function readProvisioningContext(repo) {
  let token;
  try {
    token = await humanToken();
  } catch {
    throw new Error(
      "GitHub authentication is required for " +
        repo +
        ". Run gh auth login, then retry grait init.",
    );
  }
  const api = new GitHub(token);
  const operator = await api.request("user");
  const repository = await api.request("repos/" + repo);
  if (operator.type !== "User" || !githubLogin(operator.login) || !repository.permissions?.admin)
    throw new Error(
      "An authorized human repository administrator must apply setup for " + repo + ".",
    );
  return { api, token, operator, repository };
}

/**
 * Validates writer and reviewer bindings before setup changes.
 * @param {string} repo - Target owner/repository name.
 * @param {Map<string, string>} variables - Repository Actions variables.
 * @param {object} state - Persisted setup state.
 * @returns {void} Throws when publishing App bindings are invalid.
 */
function checkSetupBindings(repo, variables, state) {
  try {
    assertSetupPublishingBindings(variables, state);
  } catch (error) {
    const names = Object.values(publishingRoles).flatMap(({ app, bot }) => [app, bot]);
    const present = names.filter((name) => variables.has(name));
    const missing = names.filter((name) => !variables.has(name));
    throw new Error(
      "Incomplete repository publishing identities for " +
        repo +
        ". " +
        error.message +
        "\nPresent: " +
        (present.join(", ") || "none") +
        "\nMissing: " +
        (missing.join(", ") || "none") +
        "\nVerify the existing writer and reviewer App installations against the private setup checkpoint. Restore bindings for those Apps or reconcile stale repository variables with an administrator before retrying. Keep existing Apps and their keys.",
    );
  }
}

/**
 * Checks installation prerequisites before changing the target.
 * @param {object} options - Resolved initialization options.
 * @returns {Promise<object>} Options completed with verified target details.
 */
export async function preflightInstallation(options) {
  const { root, repo, state } = options;
  const { api, operator, repository } = await readProvisioningContext(repo);
  const defaultBranch = repository.default_branch || options.defaultBranch;
  await assertIntegrationBranch(root, defaultBranch);
  const maintainers = options.maintainers.length ? options.maintainers : [operator.login];
  if (!maintainers.some((login) => sameLogin(login, operator.login)))
    throw new Error("Include the applying administrator among --maintainers");
  if (options.prior) return { ...options, defaultBranch, maintainers };

  const variables = publishingVariableMap(
    await api.list("repos/" + repo + "/actions/variables", "variables"),
  );
  if (variables.get(REPOSITORY_VARIABLES.AUTOMATION_ENABLED) === AUTOMATION_ENABLED_VALUES.TRUE)
    throw new Error(
      "Pause the existing workflow for " + repo + " before applying installation changes.",
    );
  checkSetupBindings(repo, variables, state);
  try {
    await preflightPublishingAppCredentials({
      variables,
      apps: state?.apps,
      keys: { writer: options.writerKey, reviewer: options.reviewerKey },
    });
  } catch (error) {
    throw new Error(`Cannot reuse publishing App credentials for ${repo}. ${error.message}`);
  }
  const owner = variables.get(REPOSITORY_VARIABLES.PROJECT_OWNER);
  const number = variables.get(REPOSITORY_VARIABLES.PROJECT_NUMBER);
  if (
    (owner && options.projectOwner && !sameLogin(owner, options.projectOwner)) ||
    (number && options.projectNumber && number !== options.projectNumber)
  )
    throw new Error(
      "The selected Project differs from the recorded binding for " +
        repo +
        ". Reuse the recorded owner and number.",
    );
  if (
    !number &&
    !options.projectNumber &&
    !variables.get(REPOSITORY_VARIABLES.PROJECT_ID) &&
    variables.get(REPOSITORY_VARIABLES.PROJECT_SETUP_STATUS) === PROJECT_SETUP_STATES.CREATING
  )
    throw new Error(
      "Project creation was interrupted for " +
        repo +
        ". Inspect GitHub and retry with the existing --project-owner and --project-number.",
    );
  await verifyInitHarness(options.harness);
  return {
    ...options,
    defaultBranch,
    maintainers,
    projectSummary: number ? (owner || repo.split("/")[0]) + " #" + number : undefined,
  };
}

/**
 * Creates the required installation state and managed artifacts.
 * @param {object} options - Provisioning inputs and persisted setup state.
 * @returns {Promise<{config: object, codeowners: string}>} Generated workflow configuration and ownership file.
 */
export async function provision(options) {
  const { root, repo, store } = options;
  const { api, token, operator, repository } = await readProvisioningContext(repo);
  const maintainers = options.maintainers.length ? options.maintainers : [operator.login];
  if (!maintainers.some((login) => sameLogin(login, operator.login)))
    throw new Error("Include the applying administrator among --maintainers");
  await requireSubscription(options.harness, { login: true });
  const variables = publishingVariableMap(
    await api.list("repos/" + repo + "/actions/variables", "variables"),
  );
  if (variables.get(REPOSITORY_VARIABLES.AUTOMATION_ENABLED) === AUTOMATION_ENABLED_VALUES.TRUE)
    throw new Error("Pause the existing workflow before applying installation changes");
  checkSetupBindings(repo, variables, store.state);
  await preparePublishingApps({
    repo,
    ownerType: repository.owner.type,
    store,
    token,
    variables,
    keys: { writer: options.writerKey, reviewer: options.reviewerKey },
    openBrowser: options.noBrowser
      ? null
      : async (url) => {
          const opened = await command("gh", ["browse", url], {
            cwd: root,
            allowFailure: true,
          });
          if (opened.code) console.log("Open the printed GitHub approval URL to continue.");
        },
  });
  const stage = await privateStagingDirectory(root, "grait-provision-");
  try {
    await mkdir(join(stage, ".github"));
    await writeFile(
      join(stage, WORKFLOW_CONFIG_FILE),
      `${JSON.stringify(options.config, null, 2)}\n`,
    );
    if (options.codeowners !== undefined)
      await writeFile(join(stage, REPOSITORY_FILES.CODEOWNERS), options.codeowners);
    const args = [
      ...(bundledRuntime
        ? [runtimeFile, INTERNAL_FLAGS.RUNTIME, CLI_COMMANDS.BOOTSTRAP]
        : [packageResource("scripts/bootstrap.mjs")]),
      `--${CLI_OPTIONS.APPLY}`,
      `--${CLI_OPTIONS.REPO}`,
      repo,
      `--${CLI_OPTIONS.MAINTAINERS}`,
      maintainers.join(","),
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
      `--${CLI_OPTIONS.SETUP_ROOT}`,
      root,
      `--${SETUP_STATE_KEYS.REVIEWER_LOGIN}`,
      `${store.state.apps.reviewer.slug}[bot]`,
    ];
    for (const [key, flag] of [
      ["projectOwner", SETUP_STATE_KEYS.PROJECT_OWNER],
      ["projectNumber", SETUP_STATE_KEYS.PROJECT_NUMBER],
    ])
      if (options[key]) args.push(`--${flag}`, String(options[key]));
    if (options.acknowledgeUnenforcedRules)
      args.push(`--${CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES}`);
    const result = await command(process.execPath, args, {
      cwd: stage,
      allowFailure: true,
      interactive: true,
      env: {
        ...withoutCredentials(),
        GH_TOKEN: token,
        ...(process.env.PROJECT_TOKEN ? { PROJECT_TOKEN: process.env.PROJECT_TOKEN } : {}),
      },
    });
    if (result.code !== EXIT_CODES.SUCCESS) {
      const error = new Error(
        result.code === EXIT_CODES.SETUP_PENDING
          ? "Ruleset configuration is pending. Resume after configuring it, or explicitly use --acknowledge-unenforced-rules. Saved Apps and Project will be reused."
          : "Provisioning did not complete. Preserve private App credentials and resume the same installation; the target remains unchanged.",
      );
      if (result.code === EXIT_CODES.SETUP_PENDING)
        error.code = SETUP_ERROR_CODES.RULESET_SETUP_PENDING;
      throw error;
    }
    if (store.state.setupPublishingBindingsPending) {
      delete store.state.setupPublishingBindingsPending;
      await store.save();
    }
    return {
      config: JSON.parse(await readFile(join(stage, WORKFLOW_CONFIG_FILE), "utf8")),
      codeowners: await readFile(join(stage, REPOSITORY_FILES.CODEOWNERS), "utf8"),
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
