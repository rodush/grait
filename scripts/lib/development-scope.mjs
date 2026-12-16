import { sameLogin, validateConfig } from "./policy.mjs";
import { assertApplicationRunner } from "./verification.mjs";
import { WORKFLOW_CONFIG_FILE } from "./constants.mjs";

const sourceRepository = "rodush/grait";

/**
 * Loads the trusted source-repository development configuration.
 * @param {object} config Local repository configuration.
 * @param {{request: function(string):Promise.<object>}} api GitHub API client.
 * @param {{trustedConfig: boolean=}} [options] Load adopter policy from its default branch as well.
 * @returns {Promise<{config: object, development: boolean}>} Validated configuration and source-development mode.
 */
export async function repositoryDevelopmentConfig(config, api, { trustedConfig = false } = {}) {
  const { controllerRepository: repository } = config;
  const source = sameLogin(repository, sourceRepository);
  if (!source && !trustedConfig) return { config, development: false };
  const trustedBranch = source ? "the GRAIT default branch" : "the repository default branch";

  // The Contents API uses the repository's default branch when no ref is supplied.
  let file;
  try {
    file = await api.request(`repos/${repository}/contents/${WORKFLOW_CONFIG_FILE}`);
  } catch (error) {
    if (error?.status === 404)
      throw new Error(`Missing trusted ${WORKFLOW_CONFIG_FILE} on ${trustedBranch}`, {
        cause: error,
      });
    throw error;
  }

  if (file?.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string")
    throw new Error(`Cannot read ${WORKFLOW_CONFIG_FILE} from ${trustedBranch}`);

  try {
    const content = file.content.replace(/\r?\n/g, "");
    const bytes = Buffer.from(content, "base64");
    if (bytes.toString("base64") !== content) throw new Error("Invalid base64 content");
    const trusted = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!trusted || typeof trusted !== "object" || Array.isArray(trusted))
      throw new Error("Expected repository configuration");
    if (!sameLogin(trusted.controllerRepository, repository))
      throw new Error(
        `Trusted configuration must identify ${source ? "the GRAIT source repository" : "the controller repository"}`,
      );
    validateConfig(trusted);
    if (source) assertApplicationRunner(trusted.tdd?.runner);
    if (!source || !Object.hasOwn(trusted, "developmentWriteScope"))
      return { config: trusted, development: false };

    const { allowedWritePaths, protectedPaths } = trusted.developmentWriteScope ?? {};
    if (
      !Array.isArray(allowedWritePaths) ||
      !allowedWritePaths.length ||
      !Array.isArray(protectedPaths) ||
      protectedPaths.some(
        (path) =>
          typeof path !== "string" ||
          !/^(?:[\w.-]+\/)*[\w.-]+\/?$/.test(path) ||
          path.includes(".."),
      )
    )
      throw new Error("Explicit write and protected path arrays are required");

    return {
      config: validateConfig({
        ...trusted,
        ...(Object.hasOwn(trusted, "sourceCi") && { ci: trusted.sourceCi }),
        allowedWritePaths,
        protectedPaths,
        tdd: { ...trusted.tdd, implementationPaths: allowedWritePaths },
      }),
      development: true,
    };
  } catch (cause) {
    throw new Error(`Invalid trusted ${WORKFLOW_CONFIG_FILE} on ${trustedBranch}`, { cause });
  }
}
