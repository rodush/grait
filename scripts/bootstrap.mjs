import { parseArgs, promisify } from "node:util";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { GitHub } from "./lib/github.mjs";
import {
  repositoryRules,
  askSetupRules,
  configurationValidationCheckName,
  repositorySettings,
  resolveActionsAppId,
  rulesetSetupLog,
  preserveCodeowners,
} from "./lib/bootstrap.mjs";
import {
  assertSetupPublishingBindings,
  identityNumber,
  publishingBindings,
  publishingRoles,
  publishingVariableMap,
} from "./lib/local-auth.mjs";
import { sameLogin } from "./lib/policy.mjs";
import { SetupState } from "./lib/setup-state.mjs";
import { configureRepositoryRules } from "./lib/ruleset-setup.mjs";
import { isEntrypoint } from "./lib/entrypoint.mjs";
import { bundledRuntime } from "./lib/runtime-resources.mjs";
import {
  AUTOMATION_ENABLED_VALUES,
  CLI_OPTIONS,
  DEFAULT_CODEOWNERS,
  EXIT_CODES,
  PROJECT_SETUP_STATES,
  REPOSITORY_FILES,
  REPOSITORY_VARIABLES,
  RULESET_ENFORCEMENT_STATES,
  SETUP_ERROR_CODES,
  SETUP_STATE_KEYS,
  WORKFLOW_CONFIG_FILE,
} from "./lib/constants.mjs";
import { projectBinding, projectBindingRepository } from "./lib/naming.mjs";

/** Placeholder shown in the plan for values the operator has not supplied. */
const UNCONFIGURED = "UNCONFIGURED";

/**
 * Runs the bootstrap CLI workflow.
 * @param {string[]} [args=process.argv.slice(2)] - Bootstrap command-line arguments.
 * @returns {Promise<void>} Resolves after planning or applying bootstrap configuration.
 */
export async function bootstrapMain(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: {
      [CLI_OPTIONS.REPO]: { type: "string" },
      [SETUP_STATE_KEYS.PROJECT_OWNER]: { type: "string" },
      [SETUP_STATE_KEYS.PROJECT_NUMBER]: { type: "string" },
      [CLI_OPTIONS.MAINTAINERS]: { type: "string" },
      [SETUP_STATE_KEYS.WRITER_LOGIN]: { type: "string" },
      [SETUP_STATE_KEYS.REVIEWER_LOGIN]: { type: "string" },
      [CLI_OPTIONS.WRITER_BOT_USER_ID]: { type: "string" },
      [CLI_OPTIONS.REVIEWER_APP_ID]: { type: "string" },
      [CLI_OPTIONS.REVIEWER_BOT_USER_ID]: { type: "string" },
      [CLI_OPTIONS.SETUP_ROOT]: { type: "string" },
      [SETUP_STATE_KEYS.RELEASE_APP_ID]: { type: "string" },
      [CLI_OPTIONS.STATUS_APP_ID]: { type: "string" },
      [CLI_OPTIONS.APPLY]: { type: "boolean", default: false },
      [CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]: { type: "boolean" },
    },
  });
  const config = JSON.parse(await readFile(WORKFLOW_CONFIG_FILE, "utf8"));
  const repo = values[CLI_OPTIONS.REPO] || config.controllerRepository;
  let projectOwner = values[SETUP_STATE_KEYS.PROJECT_OWNER] || repo?.split("/")[0];
  const maintainers = (values[CLI_OPTIONS.MAINTAINERS] || "")
    .split(",")
    .map((name) => name.trim().replace(/^@/, ""))
    .filter(Boolean);
  const plan = {
    repository: repo || UNCONFIGURED,
    projectOwner: projectOwner || UNCONFIGURED,
    project: values[SETUP_STATE_KEYS.PROJECT_NUMBER]
      ? `Bind project ${values[SETUP_STATE_KEYS.PROJECT_NUMBER]}`
      : "Create a project with a default Kanban view",
    statuses: config.statuses,
    maxInProgress: config.maxInProgress,
    maxReviewRounds: config.maxReviewRounds,
    engine: config.engine,
    authentication: config.authentication,
    maintainers,
    writer: values[SETUP_STATE_KEYS.WRITER_LOGIN] || UNCONFIGURED,
    reviewer: values[SETUP_STATE_KEYS.REVIEWER_LOGIN] || UNCONFIGURED,
    askSetupRules,
    repositorySettings,
    rulesets: [
      "Required delivery gates (staged disabled until activation)",
      "Release tag protections (active immediately, with creation and immutability rules for writers without bypass)",
    ],
    releaseEnvironment:
      "Selected human maintainers approve releases; the requesting human may approve",
    automationEnabled: false,
    acknowledgeUnenforcedRules: Boolean(values[CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]),
  };

  if (!values[CLI_OPTIONS.APPLY]) {
    console.log(JSON.stringify(plan, null, 2));
    console.log(
      "Plan only. Supply all identities and use --apply to configure a derived repository.",
    );
  } else {
    try {
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "") || !/^[\w-]+$/.test(projectOwner || ""))
        throw new Error("Provide --repo owner/repo and a valid --project-owner");
      if (
        !maintainers.length ||
        !values[SETUP_STATE_KEYS.WRITER_LOGIN] ||
        !values[SETUP_STATE_KEYS.REVIEWER_LOGIN]
      )
        throw new Error("Maintainers, writer login, and reviewer login are required");
      if (
        sameLogin(values[SETUP_STATE_KEYS.WRITER_LOGIN], values[SETUP_STATE_KEYS.REVIEWER_LOGIN]) ||
        maintainers.some(
          (name) =>
            sameLogin(name, values[SETUP_STATE_KEYS.WRITER_LOGIN]) ||
            sameLogin(name, values[SETUP_STATE_KEYS.REVIEWER_LOGIN]),
        )
      )
        throw new Error(
          "Human operators, implementation identity, and reviewer identity must be separate",
        );
      if (
        values[SETUP_STATE_KEYS.PROJECT_NUMBER] &&
        !/^[1-9]\d*$/.test(values[SETUP_STATE_KEYS.PROJECT_NUMBER])
      )
        throw new Error("Invalid project number");
      const suppliedStatusAppId = values[CLI_OPTIONS.STATUS_APP_ID];
      if (suppliedStatusAppId !== undefined && !identityNumber(suppliedStatusAppId))
        throw new Error("Status App ID must be a positive safe integer");
      const hasNumericOptions = [
        CLI_OPTIONS.WRITER_BOT_USER_ID,
        CLI_OPTIONS.REVIEWER_APP_ID,
        CLI_OPTIONS.REVIEWER_BOT_USER_ID,
      ].some((name) => values[name] !== undefined);
      const suppliedBindings = hasNumericOptions
        ? publishingBindings({
            writer: {
              id: identityNumber(suppliedStatusAppId),
              botUserId: identityNumber(values[CLI_OPTIONS.WRITER_BOT_USER_ID]),
            },
            reviewer: {
              id: identityNumber(values[CLI_OPTIONS.REVIEWER_APP_ID]),
              botUserId: identityNumber(values[CLI_OPTIONS.REVIEWER_BOT_USER_ID]),
            },
          })
        : null;
      const token =
        process.env.GH_TOKEN ||
        (await promisify(execFile)("gh", ["auth", "token"], { encoding: "utf8" })).stdout.trim();
      const api = new GitHub(token);
      const actionsAppId = await resolveActionsAppId(api);
      const projectApi = new GitHub(process.env.PROJECT_TOKEN || token);
      const actors = [];
      for (const login of maintainers) {
        const user = await api.request(`users/${encodeURIComponent(login)}`);
        if (user.type !== "User")
          throw new Error(`Maintainer ${login} is not a human user account`);
        actors.push(user);
      }
      const repository = await api.request(`repos/${repo}`);
      const currentVariables = await api.list(`repos/${repo}/actions/variables`, "variables");
      const publishedVariables = publishingVariableMap(currentVariables);
      /**
       * Reads the configured repository variable by name.
       * @param {string} name Repository variable name.
       * @returns {string|undefined} Configured variable value, if present.
       */
      const variable = (name) => publishedVariables.get(name);
      const roles = Object.values(publishingRoles);
      const bindingNames = roles.flatMap(({ app, bot }) => [app, bot]);
      const hasPublishingVariables = roles.some(({ app, bot, login }) =>
        [app, bot, login].some((name) => publishedVariables.has(name)),
      );
      if (hasPublishingVariables) {
        const partial = bindingNames.some((name) => !publishedVariables.has(name));
        const { state } =
          partial && suppliedBindings
            ? await SetupState.read(repo, values[CLI_OPTIONS.SETUP_ROOT])
            : { state: {} };
        assertSetupPublishingBindings(publishedVariables, state);
        if (partial)
          for (const [name, expected] of Object.entries(publishingBindings(state.apps)))
            if (suppliedBindings[name] !== expected)
              throw new Error(
                "Bootstrap publishing identities differ from the verified setup checkpoint",
              );
      }
      for (const [name, expected] of Object.entries(suppliedBindings ?? {}))
        if (publishedVariables.has(name) && variable(name) !== expected)
          throw new Error(
            `Bootstrap publishing identity differs from the recorded value for ${name}`,
          );
      /**
       * Creates or updates a repository Actions variable.
       * @param {string} name - Variable name.
       * @param {string|number|boolean} value - Value to store.
       * @returns {Promise<void>} Resolves after the variable is updated locally and remotely.
       */
      async function setVariable(name, value) {
        const existing = currentVariables.find((item) => item.name === name);
        await api.request(
          existing ? `repos/${repo}/actions/variables/${name}` : `repos/${repo}/actions/variables`,
          { method: existing ? "PATCH" : "POST", body: { name, value: String(value) } },
        );
        if (existing) existing.value = String(value);
        else currentVariables.push({ name, value: String(value) });
        publishedVariables.set(name, String(value));
      }
      if (config.controllerRepository && !sameLogin(config.controllerRepository, repo))
        throw new Error("Configured orchestrator belongs to another repository");
      const operator = await api.request("user");
      if (
        operator.type !== "User" ||
        !actors.some((actor) => sameLogin(actor.login, operator.login))
      )
        throw new Error("Bootstrap must authenticate as a configured human operator");
      if (variable(REPOSITORY_VARIABLES.PROJECT_OWNER)) {
        if (
          values[SETUP_STATE_KEYS.PROJECT_OWNER] &&
          !sameLogin(
            values[SETUP_STATE_KEYS.PROJECT_OWNER],
            variable(REPOSITORY_VARIABLES.PROJECT_OWNER),
          )
        )
          throw new Error("Project owner conflicts with the recorded Project binding");
        projectOwner = variable(REPOSITORY_VARIABLES.PROJECT_OWNER);
      }
      const recordedNumber = variable(REPOSITORY_VARIABLES.PROJECT_NUMBER);
      if (recordedNumber && !/^[1-9]\d*$/.test(recordedNumber))
        throw new Error("Recorded Project number is invalid");
      if (
        recordedNumber &&
        values[SETUP_STATE_KEYS.PROJECT_NUMBER] &&
        recordedNumber !== values[SETUP_STATE_KEYS.PROJECT_NUMBER]
      )
        throw new Error("Project number conflicts with the recorded Project binding");
      const projectNumber = values[SETUP_STATE_KEYS.PROJECT_NUMBER] || recordedNumber;
      const recordedId = variable(REPOSITORY_VARIABLES.PROJECT_ID);
      if (
        !recordedId &&
        !projectNumber &&
        variable(REPOSITORY_VARIABLES.PROJECT_SETUP_STATUS) === PROJECT_SETUP_STATES.CREATING
      )
        throw new Error(
          "Project creation was interrupted. Inspect GitHub and provide the existing --project-number before retrying",
        );
      if (
        currentVariables.some(
          (item) =>
            item.name === REPOSITORY_VARIABLES.AUTOMATION_ENABLED &&
            item.value === AUTOMATION_ENABLED_VALUES.TRUE,
        )
      )
        throw new Error("Disable automation before reconfiguring a live repository");
      if (!currentVariables.some((item) => item.name === REPOSITORY_VARIABLES.AUTOMATION_ENABLED)) {
        await api.request(`repos/${repo}/actions/variables`, {
          method: "POST",
          body: {
            name: REPOSITORY_VARIABLES.AUTOMATION_ENABLED,
            value: AUTOMATION_ENABLED_VALUES.FALSE,
          },
        });
        currentVariables.push({
          name: REPOSITORY_VARIABLES.AUTOMATION_ENABLED,
          value: AUTOMATION_ENABLED_VALUES.FALSE,
        });
      }
      const owner = await api.request(`users/${projectOwner}`);
      let project;
      let newlyCreated = false;
      if (projectNumber) {
        const result = await projectApi.graphql(
          `query($owner: String!, $number: Int!) {
        repositoryOwner(login: $owner) {
          ... on User { projectV2(number: $number) { id number url shortDescription } }
          ... on Organization { projectV2(number: $number) { id number url shortDescription } }
        }
      }`,
          { owner: projectOwner, number: Number(projectNumber) },
        );
        project = result.repositoryOwner?.projectV2;
        if (!project) throw new Error("Existing project is inaccessible");
      } else if (recordedId) {
        const result = await projectApi.graphql(
          `query($id: ID!) { node(id: $id) { ... on ProjectV2 { id number url shortDescription } } }`,
          { id: recordedId },
        );
        project = result.node;
        if (!project?.id || !project.number) throw new Error("Recorded Project is inaccessible");
      } else {
        await setVariable(REPOSITORY_VARIABLES.PROJECT_SETUP_STATUS, PROJECT_SETUP_STATES.CREATING);
        const result = await projectApi.graphql(
          `mutation($owner: ID!, $title: String!) {
        createProjectV2(input: { ownerId: $owner, title: $title }) { projectV2 { id number url shortDescription } }
      }`,
          { owner: owner.node_id, title: `${repository.name} development` },
        );
        project = result.createProjectV2.projectV2;
        newlyCreated = true;
        console.log(
          `Created ${project.url}; if setup fails, rerun with --project-number ${project.number}`,
        );
      }
      if (!project?.id || !Number.isSafeInteger(project.number) || project.number < 1)
        throw new Error("GitHub returned an invalid Project identity");
      if (recordedId && project.id !== recordedId)
        throw new Error("Project identity conflicts with the recorded Project binding");
      const binding = projectBinding(repo);
      const previousBinding = projectBindingRepository(project.shortDescription);
      if (previousBinding && !sameLogin(previousBinding, repo))
        throw new Error("Project is already bound to another orchestrator repository");
      // Save the returned identity before further configuration; never create a duplicate on retry.
      await setVariable(REPOSITORY_VARIABLES.PROJECT_ID, project.id);
      await setVariable(REPOSITORY_VARIABLES.PROJECT_NUMBER, project.number);
      await setVariable(REPOSITORY_VARIABLES.PROJECT_OWNER, projectOwner);
      if (newlyCreated) {
        await setVariable(REPOSITORY_VARIABLES.PROJECT_CREATED_ID, project.id);
        await setVariable(REPOSITORY_VARIABLES.PROJECT_SETUP_STATUS, PROJECT_SETUP_STATES.CREATED);
      }
      const initializeProject =
        newlyCreated ||
        (recordedId === project.id &&
          variable(REPOSITORY_VARIABLES.PROJECT_CREATED_ID) === project.id &&
          variable(REPOSITORY_VARIABLES.PROJECT_SETUP_STATUS) === PROJECT_SETUP_STATES.CREATED);
      const description = previousBinding
        ? project.shortDescription
        : [project.shortDescription, binding].filter(Boolean).join(" ");
      if (description.length > 256)
        throw new Error(
          "Shorten the project description to make room for its orchestrator binding",
        );
      const details = await projectApi.graphql(
        `query($id: ID!) {
      node(id: $id) { ... on ProjectV2 {
        fields(first: 100) { nodes { ... on ProjectV2SingleSelectField { id name options { name } } } }
        views(first: 100) { nodes { id name layout } }
      } }
    }`,
        { id: project.id },
      );
      const status = details.node.fields.nodes.find((field) => field.name === "Status");
      if (!status) throw new Error("Project has no Status field");
      const names = Object.values(config.statuses);
      if (
        !initializeProject &&
        names.some((name) => !status.options.some((option) => option.name === name))
      )
        throw new Error(
          "Configure all five Status options on the existing project before binding it",
        );
      if (initializeProject) {
        const colors = ["GRAY", "BLUE", "YELLOW", "PURPLE", "GREEN"];
        await projectApi.graphql(
          `mutation($field: ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]!) {
        updateProjectV2Field(input: { fieldId: $field, singleSelectOptions: $options }) { projectV2Field { ... on ProjectV2SingleSelectField { id } } }
      }`,
          {
            field: status.id,
            options: names.map((name, index) => ({
              name,
              color: colors[index],
              description: name,
            })),
          },
        );
        const firstView = details.node.views.nodes[0];
        if (firstView)
          await projectApi.graphql(
            `mutation($id: ID!) { updateProjectV2View(input: { viewId: $id, name: "Kanban", layout: BOARD_LAYOUT }) { projectV2View { id } } }`,
            { id: firstView.id },
          );
        else
          await projectApi.graphql(
            `mutation($id: ID!) { createProjectV2View(input: { projectId: $id, name: "Kanban", layout: BOARD_LAYOUT }) { projectV2View { id } } }`,
            { id: project.id },
          );
      }
      await projectApi.graphql(
        `mutation($id: ID!, $description: String!) { updateProjectV2(input: { projectId: $id, shortDescription: $description }) { projectV2 { id } } }`,
        { id: project.id, description },
      );
      await projectApi.graphql(
        `mutation($project: ID!, $repository: ID!) { linkProjectV2ToRepository(input: { projectId: $project, repositoryId: $repository }) { repository { id } } }`,
        { project: project.id, repository: repository.node_id },
      );
      await setVariable(
        REPOSITORY_VARIABLES.PROJECT_SETUP_STATUS,
        PROJECT_SETUP_STATES.INITIALIZED,
      );
      await api.request(`repos/${repo}`, { method: "PATCH", body: repositorySettings });
      const recordedWriter = variable(publishingRoles.writer.app);
      if (recordedWriter && suppliedStatusAppId && recordedWriter !== suppliedStatusAppId)
        throw new Error("Status App ID differs from the recorded writer identity");
      const statusAppId =
        identityNumber(suppliedStatusAppId ?? recordedWriter) ??
        (values[SETUP_STATE_KEYS.WRITER_LOGIN].endsWith("[bot]")
          ? (
              await api.request(
                `apps/${values[SETUP_STATE_KEYS.WRITER_LOGIN].replace(/\[bot\]$/, "")}`,
              )
            ).id
          : null);
      const releaseAppId =
        values[SETUP_STATE_KEYS.RELEASE_APP_ID] ?? variable(REPOSITORY_VARIABLES.RELEASE_APP_ID);
      if (releaseAppId) {
        const reviewerAppId =
          identityNumber(
            suppliedBindings?.REVIEW_APP_ID ?? variable(publishingRoles.reviewer.app),
          ) ??
          (
            await api.request(
              `apps/${values[SETUP_STATE_KEYS.REVIEWER_LOGIN].replace(/\[bot\]$/, "")}`,
            )
          ).id;
        if ([statusAppId, reviewerAppId].includes(Number(releaseAppId)))
          throw new Error("Release App must be separate from implementation and review Apps");
      }
      await setVariable(
        REPOSITORY_VARIABLES.RULESET_ENFORCEMENT,
        RULESET_ENFORCEMENT_STATES.PENDING,
      );
      const { enforcement } = await configureRepositoryRules({
        api,
        repo,
        rules: repositoryRules(
          actors,
          statusAppId,
          releaseAppId,
          actionsAppId,
          values[CLI_OPTIONS.SETUP_ROOT] ? configurationValidationCheckName : undefined,
        ),
        phase: "stage",
        preserveActiveBranchRules: Boolean(values[CLI_OPTIONS.SETUP_ROOT]),
        acknowledgeUnenforced: Boolean(values[CLI_OPTIONS.ACKNOWLEDGE_UNENFORCED_RULES]),
        ...(values[CLI_OPTIONS.SETUP_ROOT]
          ? {
              prompt: () => askSetupRules(),
              log: rulesetSetupLog,
            }
          : {}),
      });
      await setVariable(REPOSITORY_VARIABLES.RULESET_ENFORCEMENT, enforcement);
      for (const [name, color] of [
        [config.labels.automated, "0E8A16"],
        [config.labels.admitted, "1D76DB"],
        [config.labels.paused, "FBCA04"],
        [config.labels.needsHuman, "B60205"],
      ]) {
        const labels = await api.list(`repos/${repo}/labels`);
        if (!labels.some((label) => label.name === name))
          await api.request(`repos/${repo}/labels`, { method: "POST", body: { name, color } });
      }
      if (values[SETUP_STATE_KEYS.RELEASE_APP_ID]) {
        await api.request(`repos/${repo}/environments/release`, {
          method: "PUT",
          body: {
            prevent_self_review: false,
            reviewers: actors.map((actor) => ({
              type: "User",
              id: actor.id,
            })),
            deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
          },
        });
      }
      const variables = {
        ...(values[SETUP_STATE_KEYS.RELEASE_APP_ID]
          ? { [REPOSITORY_VARIABLES.RELEASE_APP_ID]: values[SETUP_STATE_KEYS.RELEASE_APP_ID] }
          : {}),
        [REPOSITORY_VARIABLES.PROJECT_ID]: project.id,
        [REPOSITORY_VARIABLES.PROJECT_NUMBER]: String(project.number),
        [REPOSITORY_VARIABLES.PROJECT_OWNER]: projectOwner,
        ...(suppliedBindings && {
          ...suppliedBindings,
          [REPOSITORY_VARIABLES.AUTOMATION_LOGIN]: values[SETUP_STATE_KEYS.WRITER_LOGIN],
          [REPOSITORY_VARIABLES.REVIEW_LOGIN]: values[SETUP_STATE_KEYS.REVIEWER_LOGIN],
        }),
        [REPOSITORY_VARIABLES.AUTOMATION_ENABLED]: AUTOMATION_ENABLED_VALUES.FALSE,
      };
      for (const [name, value] of Object.entries(variables)) await setVariable(name, value);
      config.controllerRepository = repo;
      config.humanOperators = actors.map((actor) => actor.login);
      await writeFile(WORKFLOW_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
      const originalOwners = await readFile(REPOSITORY_FILES.CODEOWNERS, "utf8").catch((error) => {
        if (error.code === "ENOENT") return DEFAULT_CODEOWNERS;
        throw error;
      });
      await writeFile(
        REPOSITORY_FILES.CODEOWNERS,
        preserveCodeowners(originalOwners, config.humanOperators),
      );
      console.log(
        `Configured ${project.url}. Automation remains disabled. Commit the local configuration, install credentials, and follow docs/setup.md before enabling.`,
      );
    } catch (error) {
      console.error(error.message);
      console.error(
        "Setup can be partially applied. Inspect the repository and project before rerunning; automation has not been enabled.",
      );
      process.exitCode =
        error.code === SETUP_ERROR_CODES.RULESET_SETUP_PENDING
          ? EXIT_CODES.SETUP_PENDING
          : EXIT_CODES.FAILURE;
    }
  }
}

if (!bundledRuntime && isEntrypoint(import.meta.url)) await bootstrapMain();
