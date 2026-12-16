import { readFile } from "node:fs/promises";
import { repositoryDevelopmentConfig } from "./development-scope.mjs";
import { GitHub } from "./github.mjs";
import { Project } from "./project.mjs";
import { sameLogin, validateConfig } from "./policy.mjs";
import {
  assertPublishingBindings,
  humanToken,
  publishingVariableMap,
  verifyPublishingIdentity,
} from "./local-auth.mjs";
import { SetupState } from "./setup-state.mjs";
import {
  AUTOMATION_ENABLED_VALUES,
  REPOSITORY_VARIABLES,
  ROLES,
  WORKFLOW_CONFIG_FILE,
} from "./constants.mjs";

/**
 * Loads the local repository and workflow context.
 * @param {{reviewer: boolean=, setupReview: boolean=, trustedConfig: boolean=}} [options] Select reviewer identity or staged setup review.
 * @returns {Promise<{config: object, development: boolean, repo: string, api: GitHub, humanApi: GitHub, project: Project, writer: string, reviewer: string|undefined, writerId: number, reviewerId: number, reviewerApi: GitHub|undefined, store: SetupState}>} Validated local repository and workflow context.
 */
export async function localContext({
  reviewer = false,
  setupReview = false,
  trustedConfig = false,
} = {}) {
  const repositoryConfig = validateConfig(JSON.parse(await readFile(WORKFLOW_CONFIG_FILE, "utf8")));
  const repo = repositoryConfig.controllerRepository;
  if (!repo) throw new Error("Run npm run setup first");
  const { directory, state } = await SetupState.read(repo);
  if (!state.enabled && !setupReview)
    throw new Error("This host is not activated. Follow docs/installation.md");
  const store = new SetupState(directory, state);
  await store.acquire();
  try {
    const humanApi = new GitHub(await humanToken());
    const { config, development } = await repositoryDevelopmentConfig(repositoryConfig, humanApi, {
      trustedConfig,
    });
    if (setupReview) {
      const actor = await humanApi.request("user");
      if (
        !reviewer ||
        actor.type !== "User" ||
        !config.humanOperators.some((login) => login.toLowerCase() === actor.login.toLowerCase())
      )
        throw new Error(
          "Staged setup review requires a configured human operator and the reviewer publishing operation",
        );
    }
    const variables = publishingVariableMap(
      await humanApi.list(`repos/${repo}/actions/variables`, "variables"),
    );
    assertPublishingBindings(variables, state.apps);
    if (
      variables.get(REPOSITORY_VARIABLES.AUTOMATION_ENABLED) !== AUTOMATION_ENABLED_VALUES.TRUE &&
      !setupReview
    )
      throw new Error("Repository automation is paused");
    const project = await new Project(
      new GitHub(process.env.PROJECT_TOKEN || (await humanToken())),
      variables.get(REPOSITORY_VARIABLES.PROJECT_ID),
      config.statuses,
    ).load();
    const writer = await verifyPublishingIdentity(state.apps.writer, {
      repo,
      role: ROLES.WRITER,
    });
    const reviewerIdentity = reviewer
      ? await verifyPublishingIdentity(state.apps.reviewer, {
          repo,
          role: ROLES.REVIEWER,
        })
      : undefined;
    /**
     * Refreshes the live repository and Project gates during a long review recovery.
     * @returns {Promise<void>} Resolves while local automation remains enabled and bound.
     */
    const refreshReviewControls = async () => {
      const variable = await humanApi.request(
        `repos/${repo}/actions/variables/${REPOSITORY_VARIABLES.AUTOMATION_ENABLED}`,
      );
      if (variable.value !== AUTOMATION_ENABLED_VALUES.TRUE)
        throw new Error("Repository automation is paused");
      await project.load();
      if (!sameLogin(project.controller, repo))
        throw new Error("Repository and Project must remain bound to this orchestrator");
    };
    return {
      config,
      development,
      repo,
      api: new GitHub(writer.token),
      humanApi,
      project,
      writer: writer.login,
      reviewer: reviewerIdentity?.login,
      writerId: writer.botUserId,
      reviewerId: state.apps.reviewer.botUserId,
      reviewerApi: reviewerIdentity ? new GitHub(reviewerIdentity.token) : undefined,
      store,
      refreshReviewControls,
    };
  } catch (error) {
    await store.release();
    throw error;
  }
}
