import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { resolve } from "node:path";
import { GitHub } from "./lib/github.mjs";
import { SetupState } from "./lib/setup-state.mjs";
import {
  assertPublishingBindings,
  publishingRoles,
  publishingVariableMap,
  verifyPublishingIdentity,
} from "./lib/local-auth.mjs";
import { Project } from "./lib/project.mjs";
import { digest, sameLogin, validateConfig } from "./lib/policy.mjs";
import { configureRepositoryRules } from "./lib/ruleset-setup.mjs";
import { isEntrypoint } from "./lib/entrypoint.mjs";
import { bundledRuntime } from "./lib/runtime-resources.mjs";
import {
  askSetupRules,
  installedValidationCheckName,
  interruptionError,
  repositoryRules,
  resolveActionsAppId,
  rulesetSetupLog,
  setupError,
  setupWarning,
  verifyActiveRepositoryRules,
} from "./lib/bootstrap.mjs";
import {
  AUTOMATION_ENABLED_VALUES,
  CLI_OPTIONS,
  EXIT_CODES,
  GITHUB_STATES,
  REPOSITORY_FILES,
  REPOSITORY_VARIABLES,
  RULESET_ENFORCEMENT_STATES,
  SETUP_ERROR_CODES,
  WORKFLOW_CONFIG_FILE,
} from "./lib/constants.mjs";

/**
 * Runs the activation CLI workflow.
 * @param {string[]} [args=process.argv.slice(2)] Activation command-line arguments.
 * @param {{readInstalled: Function=, verifyMerge: Function=, workflow: string=, cwd: string=}} [options] Activation dependencies and target settings.
 * @returns {Promise<number>} Activation process exit code.
 */
export async function activateMain(
  args = process.argv.slice(2),
  { readInstalled, verifyMerge, workflow = REPOSITORY_FILES.CI_WORKFLOW, cwd = process.cwd() } = {},
) {
  const packaged = Boolean(readInstalled);
  const controller = new AbortController();
  /**
   * Cancels activation when the operator interrupts setup.
   * @returns {void}
   */
  const interrupt = () => controller.abort(interruptionError());
  /**
   * Throws the abort reason if activation has been interrupted.
   * @returns {void}
   */
  const checkInterrupted = () => controller.signal.throwIfAborted();
  let store;
  let step = "reading the installed configuration";
  let status = EXIT_CODES.SUCCESS;
  process.on("SIGINT", interrupt);
  try {
    const { values } = parseArgs({
      args,
      options: { [CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]: { type: "boolean" } },
    });
    const installed = packaged ? await readInstalled(cwd) : null;
    const localText = installed
      ? installed.artifacts[WORKFLOW_CONFIG_FILE]
      : await readFile(resolve(cwd, WORKFLOW_CONFIG_FILE), "utf8");
    const config = installed?.config || validateConfig(JSON.parse(localText));
    if (!config.controllerRepository || !config.humanOperators.length)
      throw new Error("Run bootstrap and configure human operators first");
    step = "acquiring the local setup lock";
    const { directory, state } = await SetupState.read(config.controllerRepository, cwd);
    store = new SetupState(directory, state);
    await store.acquire({
      recoverStale: true,
      onStale: (pid) =>
        setupWarning("Recovered a stale setup lock from stopped process " + pid + "."),
    });
    checkInterrupted();
    step = "verifying GitHub administrator access";
    const token =
      process.env.GH_TOKEN ||
      (await promisify(execFile)("gh", ["auth", "token"], { encoding: "utf8" })).stdout.trim();
    const api = new GitHub(token);
    const repo = config.controllerRepository;
    const repository = await api.request(`repos/${repo}`);
    const operator = await api.request("user");
    if (
      operator.type !== "User" ||
      !config.humanOperators.some((login) => sameLogin(login, operator.login)) ||
      !repository.permissions?.admin
    )
      throw new Error("Activation requires a configured human repository administrator");
    step = "verifying the configuration PR and default-branch artifacts";
    const head = await api.request(
      `repos/${repo}/commits/${encodeURIComponent(repository.default_branch)}`,
    );
    const ref = packaged ? head.sha : repository.default_branch;
    const committedFiles = installed?.artifacts || { [WORKFLOW_CONFIG_FILE]: localText };
    /**
     * Verifies the remote configuration files match their committed contents.
     * @param {string} at Branch name or commit SHA to inspect.
     * @returns {Promise<void>}
     * @throws {Error} If any remote managed artifact differs from its expected content.
     */
    async function verifyCommittedFiles(at) {
      for (const [path, text] of Object.entries(committedFiles)) {
        const remote = await api
          .request(
            `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(at)}`,
          )
          .catch((error) => {
            if (error.status !== 404 || !packaged) throw error;
            return null;
          });
        if (remote && digest(Buffer.from(remote.content, "base64")) === digest(text)) continue;
        if (packaged)
          throw new Error(
            `Human merge of the current installed artifact is required before activation: ${path} does not match at ${at}`,
          );
        throw new Error("Commit the configured files to the default branch before activation");
      }
    }
    if (packaged) {
      const mergeSha = await verifyMerge({
        api,
        repo,
        defaultBranch: repository.default_branch,
        head,
      });
      await verifyCommittedFiles(ref);
      if (mergeSha !== head.sha) await verifyCommittedFiles(mergeSha);
    } else {
      await verifyCommittedFiles(ref);
    }
    step = "checking default-branch validation";
    const ci = await api.list(
      "repos/" +
        repo +
        "/actions/workflows/" +
        workflow +
        "/runs?head_sha=" +
        head.sha +
        "&event=push",
      "workflow_runs",
    );
    if (!ci.some((run) => run.head_sha === head.sha && run.conclusion === GITHUB_STATES.SUCCESS))
      throw new Error(
        "Successful CI on the current default-branch head is required before activation. Wait for GRAIT validation at " +
          head.sha +
          " on " +
          repository.default_branch +
          ", then retry " +
          (packaged ? "grait activate." : "npm run activate."),
      );
    checkInterrupted();
    step = "verifying the publishing Apps and Project binding";
    const variables = publishingVariableMap(
      await api.list(`repos/${repo}/actions/variables`, "variables"),
    );
    if (!variables.get(REPOSITORY_VARIABLES.PROJECT_ID))
      throw new Error(
        "Missing repository variable PROJECT_ID for " +
          repo +
          ". Reconcile the existing Project binding before retrying.",
      );
    assertPublishingBindings(variables, state.apps);
    for (const role of Object.keys(publishingRoles))
      await verifyPublishingIdentity(state.apps[role], { repo, role });
    const projectToken = process.env.PROJECT_TOKEN || token;
    const project = await new Project(
      new GitHub(projectToken),
      variables.get(REPOSITORY_VARIABLES.PROJECT_ID),
      config.statuses,
    ).load();
    if (!sameLogin(project.controller, repo))
      throw new Error("Project is bound to a different orchestrator");
    let ownerText = installed?.artifacts[REPOSITORY_FILES.CODEOWNERS];
    if (!installed) {
      const owners = await api.request(
        `repos/${repo}/contents/${REPOSITORY_FILES.CODEOWNERS}?ref=${encodeURIComponent(ref)}`,
      );
      ownerText = Buffer.from(owners.content, "base64").toString();
    }
    if (
      !config.humanOperators.every((login) =>
        ownerText
          .split("\n")
          .some((line) => !line.startsWith("#") && line.split(/\s+/).includes(`@${login}`)),
      )
    )
      throw new Error("Committed CODEOWNERS must include the human operators");
    const actors = [];
    for (const login of config.humanOperators) {
      const user = await api.request(`users/${encodeURIComponent(login)}`);
      if (user.type !== "User") throw new Error("A configured operator is a bot account");
      actors.push(user);
    }
    const actionsAppId = await resolveActionsAppId(api);
    const rules = repositoryRules(
      actors,
      state.apps.writer.id,
      variables.get(REPOSITORY_VARIABLES.RELEASE_APP_ID),
      actionsAppId,
      installed
        ? installedValidationCheckName(
            committedFiles[`${REPOSITORY_FILES.WORKFLOWS_DIRECTORY}/${workflow}`],
          )
        : undefined,
    );
    const fingerprint = digest(
      JSON.stringify({
        repo,
        branch: repository.default_branch,
        artifacts: committedFiles,
        project: variables.get(REPOSITORY_VARIABLES.PROJECT_ID),
        publishing: Object.values(publishingRoles).map(({ app, bot }) => [
          variables.get(app),
          variables.get(bot),
        ]),
        operator: operator.login.toLowerCase(),
        rules,
      }),
    );
    const checkpoint = state.activation?.fingerprint === fingerprint ? state.activation : null;
    const remoteEnforcement = variables.get(REPOSITORY_VARIABLES.RULESET_ENFORCEMENT);
    let remotelyEnabled =
      variables.get(REPOSITORY_VARIABLES.AUTOMATION_ENABLED) === AUTOMATION_ENABLED_VALUES.TRUE;
    const matchedCheckpoint = checkpoint && remoteEnforcement === checkpoint.enforcement;
    step = "verifying the active repository rulesets";
    const drifted = Boolean(
      (checkpoint?.enforcement === RULESET_ENFORCEMENT_STATES.ACTIVE ||
        (remotelyEnabled && remoteEnforcement === RULESET_ENFORCEMENT_STATES.ACTIVE)) &&
      !(await verifyActiveRepositoryRules(api, repo, rules)),
    );
    const resumed = Boolean(matchedCheckpoint && remotelyEnabled && !drifted);
    if (drifted && remotelyEnabled) {
      step = "pausing automation after ruleset drift";
      checkInterrupted();
      await api.request(
        `repos/${repo}/actions/variables/${REPOSITORY_VARIABLES.AUTOMATION_ENABLED}`,
        {
          method: "PATCH",
          body: {
            name: REPOSITORY_VARIABLES.AUTOMATION_ENABLED,
            value: AUTOMATION_ENABLED_VALUES.FALSE,
          },
        },
      );
      remotelyEnabled = false;
      setupWarning(
        "The required repository rulesets changed or could not be verified. Automation is paused while you reconcile the rules.",
      );
    }
    /**
     * Persists the selected GitHub ruleset enforcement mode.
     * @param {string} value Enforcement mode to record.
     * @returns {Promise<void>}
     */
    async function recordEnforcement(value) {
      if (variables.get(REPOSITORY_VARIABLES.RULESET_ENFORCEMENT) === value) return;
      checkInterrupted();
      await api.request(
        variables.has(REPOSITORY_VARIABLES.RULESET_ENFORCEMENT)
          ? `repos/${repo}/actions/variables/${REPOSITORY_VARIABLES.RULESET_ENFORCEMENT}`
          : `repos/${repo}/actions/variables`,
        {
          method: variables.has(REPOSITORY_VARIABLES.RULESET_ENFORCEMENT) ? "PATCH" : "POST",
          body: { name: REPOSITORY_VARIABLES.RULESET_ENFORCEMENT, value },
        },
      );
      variables.set(REPOSITORY_VARIABLES.RULESET_ENFORCEMENT, value);
    }
    let enforcement = checkpoint?.enforcement;
    if (!resumed) {
      step = "configuring delivery rulesets";
      const guardedApi = {
        /**
         * Checks for interruption before making a GitHub API request.
         * @param {...(string|object)} arguments_ API endpoint path followed by optional request options.
         * @returns {Promise.<*>} Pending GitHub API response.
         */
        request(...arguments_) {
          checkInterrupted();
          return api.request(...arguments_);
        },
        /**
         * Checks for interruption before listing paginated GitHub API results.
         * @param {...string} arguments_ API endpoint path followed by the optional result property name.
         * @returns {Promise.<object[]>} Pending list of GitHub API results.
         */
        list(...arguments_) {
          checkInterrupted();
          return api.list(...arguments_);
        },
      };
      if (!remotelyEnabled) {
        checkInterrupted();
        if (
          store.state.rulesetEnforcement !== RULESET_ENFORCEMENT_STATES.PENDING ||
          store.state.enabled !== false
        ) {
          store.state.rulesetEnforcement = RULESET_ENFORCEMENT_STATES.PENDING;
          store.state.enabled = false;
          await store.save();
        }
        await recordEnforcement(RULESET_ENFORCEMENT_STATES.PENDING);
      }
      const result = await configureRepositoryRules({
        api: guardedApi,
        repo,
        rules,
        phase: "activate",
        acknowledgeUnenforced: Boolean(
          values[CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES] ||
          checkpoint?.enforcement === RULESET_ENFORCEMENT_STATES.UNENFORCED,
        ),
        prompt: () => askSetupRules(controller.signal),
        log: packaged ? rulesetSetupLog : console.log,
      });
      enforcement = result.enforcement;
      checkInterrupted();
      store.state.activation = { fingerprint, enforcement };
      await store.save();
      await recordEnforcement(enforcement);
      step = "enabling repository automation";
      checkInterrupted();
      if (!remotelyEnabled)
        await api.request(
          `repos/${repo}/actions/variables/${REPOSITORY_VARIABLES.AUTOMATION_ENABLED}`,
          {
            method: "PATCH",
            body: {
              name: REPOSITORY_VARIABLES.AUTOMATION_ENABLED,
              value: AUTOMATION_ENABLED_VALUES.TRUE,
            },
          },
        );
    }
    step = "recording local activation";
    checkInterrupted();
    store.state.rulesetEnforcement = enforcement;
    store.state.enabled = true;
    await store.save();
    if (resumed)
      console.log(
        "\nRecovered the recorded activation and reconciled the enabled repository with this host.",
      );
    const start = packaged ? "grait orchestrator start" : "npm run orchestrator -- start";
    console.log(
      enforcement === RULESET_ENFORCEMENT_STATES.ACTIVE
        ? `Delivery rules are active. Start the subscription-backed local orchestrator with ${start}.`
        : `Host activated with unenforced rules. Human approval and human merge remain required. Start the local orchestrator with ${start}.`,
    );
  } catch (error) {
    const retry = packaged ? "grait activate" : "npm run activate";
    if (controller.signal.aborted || error.code === SETUP_ERROR_CODES.SETUP_INTERRUPTED) {
      setupWarning("Activation interrupted while " + step + ". Retry with " + retry + ".");
      status = EXIT_CODES.INTERRUPTED;
    } else if (error.code === SETUP_ERROR_CODES.RULESET_SETUP_PENDING) {
      setupWarning(error.message + " Retry with " + retry + ".", process.stderr);
      status = EXIT_CODES.SETUP_PENDING;
    } else {
      setupError(
        error.message +
          "\nActivation stopped while " +
          step +
          ". Resolve this check and retry " +
          retry +
          ".",
      );
      status = EXIT_CODES.FAILURE;
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
    await store?.release();
  }
  process.exitCode = status;
  return status;
}

if (!bundledRuntime && isEntrypoint(import.meta.url)) await activateMain();
