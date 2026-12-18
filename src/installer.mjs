import { realpath } from "node:fs/promises";
import { configurationValidationCheckName, preserveCodeowners } from "../scripts/lib/bootstrap.mjs";
import { sameLogin, validateConfig } from "../scripts/lib/policy.mjs";
import { readArtifact } from "./artifact-stage.mjs";
import {
  applyArtifactTransaction,
  assertExpectedChanges,
  pendingArtifactTransaction,
  recoverArtifactTransaction,
} from "./artifact-transaction.mjs";
import {
  artifactOwnership,
  readInstallation,
  validateTarget,
  verifyOwnership,
} from "./installation-record.mjs";
import { installerStore, provision } from "./installer-services.mjs";
import { assertIntegrationBranch } from "./init-context.mjs";
import { generateProjectArtifacts } from "./project-policy.mjs";
import { canonicalPackage, resolveInstallProvenance } from "./installation-revision.mjs";
import { ciTarball } from "../scripts/lib/package-distribution.mjs";
import { isProjectNumber } from "../scripts/lib/project.mjs";
import {
  APPROVED_LIMITS,
  CLI_COMMANDS,
  DEFAULT_CODEOWNERS,
  DEFAULT_HARNESS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_MAX_READY,
  DEFAULT_REASONING,
  EXECUTION_MODE,
  INSTALLATION_FILE,
  INSTALLATION_SCHEMA_VERSION,
  INSTALLER_WORKFLOW_PATH,
  NPM_REGISTRIES,
  PACKAGE_NAME,
  PACKAGE_SCOPE,
  REPOSITORY_FILES,
  SUPPORTED_HARNESSES,
  WORKFLOW_CONFIG_FILE,
  WORKFLOW_CONFIG_SCHEMA_VERSION,
} from "../scripts/lib/constants.mjs";

/**
 * Serializes a value as indented JSON with a final newline.
 * @param {*} value - Value to serialize.
 * @returns {string} Formatted JSON text.
 */
const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Builds the default workflow configuration for the target project.
 * @returns {object} Default workflow configuration.
 */
function defaultConfig() {
  return {
    schemaVersion: WORKFLOW_CONFIG_SCHEMA_VERSION,
    engine: DEFAULT_HARNESS,
    authentication: "app",
    supportedEngines: [...SUPPORTED_HARNESSES],
    statuses: {
      backlog: "Backlog",
      ready: "Ready",
      inProgress: "In Progress",
      review: "Review",
      done: "Done",
    },
    maxReady: DEFAULT_MAX_READY,
    maxInProgress: APPROVED_LIMITS.MAX_IN_PROGRESS,
    maxReviewRounds: APPROVED_LIMITS.MAX_REVIEW_ROUNDS,
    maxRepeatedBlockingReviews: APPROVED_LIMITS.MAX_REPEATED_BLOCKING_REVIEWS,
    humanOperators: [],
    allowedWritePaths: [],
    protectedPaths: [
      ".github/",
      ".agents/",
      ".codex/",
      ".claude/",
      ".grait/",
      REPOSITORY_FILES.AGENTS_INSTRUCTIONS,
      REPOSITORY_FILES.CLAUDE_INSTRUCTIONS,
      WORKFLOW_CONFIG_FILE,
    ],
    labels: {
      automated: "agent:managed",
      paused: "agent:paused",
      needsHuman: "agent:needs-human",
      admitted: "agent:admitted",
    },
    tdd: {
      implementationPaths: [],
      profiles: { tester: { model: null }, implementer: { model: null } },
      testPatterns: [],
    },
    execution: EXECUTION_MODE,
    maxConcurrentWorkers: DEFAULT_MAX_CONCURRENT_WORKERS,
    orchestrator: { reasoning: DEFAULT_REASONING },
  };
}

/**
 * Builds the validation workflow pinned to the selected revision.
 * @param {string} revision - Immutable GRAIT Git revision.
 * @param {string|undefined} version - Exact registry release for CI-built packages.
 * @returns {string} GitHub Actions workflow source.
 */
export function pinnedValidationWorkflow(revision, version) {
  const validate = version
    ? `npm exec --yes --ignore-scripts --registry=${NPM_REGISTRIES.PUBLIC} --${PACKAGE_SCOPE}:registry=${NPM_REGISTRIES.PUBLIC} --package='${PACKAGE_NAME}@${version}' -- grait validate --revision ${revision}`
    : `npm exec --yes --allow-git=root --ignore-scripts --package='${canonicalPackage}#${revision}' -- grait validate`;
  return `name: GRAIT validation
on:
  push:
  pull_request:
permissions:
  contents: read
jobs:
  validate:
    name: ${configurationValidationCheckName}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: "24"
      - run: ${validate}
`;
}

/**
 * Collects the inputs required to install GRAIT.
 * @param {object} input - User and repository setup inputs.
 * @returns {Promise<object>} Normalized and validated installation inputs.
 */
async function installationInputs(input) {
  const root = await realpath(input.root);
  const installation = await readInstallation(root);
  const prior = installation?.record;
  const configContent = await readArtifact(root, WORKFLOW_CONFIG_FILE);
  const existingConfig = configContent === null ? {} : JSON.parse(configContent);
  const repo = input.repo ?? prior?.repository ?? existingConfig.controllerRepository;
  const harness = input.harness ?? prior?.harness ?? existingConfig.engine ?? DEFAULT_HARNESS;
  const version = input.version;
  const revision = input.verifiedRevision;
  validateTarget({ repository: repo, harness, version });
  if (
    [prior?.repository, existingConfig.controllerRepository].some(
      (candidate) => candidate && !sameLogin(candidate, repo),
    )
  )
    throw new Error("This checkout is configured for another repository");
  if (prior && prior.harness !== harness)
    throw new Error(
      `Use grait ${CLI_COMMANDS.HARNESS} switch ${harness} to change the harness. Use grait ${CLI_COMMANDS.UPGRADE} for a different pinned revision or version.`,
    );
  if (prior && (prior.revision !== revision || prior.version !== version))
    throw new Error("Use grait upgrade for a different pinned revision or version");
  const maintainers = input.maintainers ?? existingConfig.humanOperators ?? [];
  if (
    !Array.isArray(maintainers) ||
    maintainers.some((login) => typeof login !== "string" || !/^[a-zA-Z0-9-]+$/.test(login))
  )
    throw new Error("Maintainers must be GitHub user logins");
  if (
    prior &&
    maintainers.join(",").toLowerCase() !== existingConfig.humanOperators?.join(",").toLowerCase()
  )
    throw new Error("Edit the project-owned humanOperators configuration before repeating init");
  if (input.projectOwner !== undefined && !/^[\w-]+$/.test(input.projectOwner))
    throw new Error("Invalid Project owner");
  if (input.projectNumber !== undefined && !isProjectNumber(input.projectNumber))
    throw new Error("Invalid Project number");
  const config = validateConfig({
    ...defaultConfig(),
    ...existingConfig,
    engine: harness,
    controllerRepository: repo,
    humanOperators: maintainers,
  });
  return {
    ...input,
    root,
    repo,
    revision,
    version,
    harness,
    maintainers,
    config,
    prior,
    project: input.project || prior?.project || {},
    initial: {
      [WORKFLOW_CONFIG_FILE]: configContent,
      [INSTALLATION_FILE]: installation?.content ?? null,
    },
  };
}

/**
 * Prepares and validates artifacts before the installation plan is applied.
 * @param {object} options - Validated installation inputs.
 * @returns {Promise<object>} Current artifacts, generated policy, and workflow content.
 */
async function prepareArtifacts(options) {
  const generated = await generateProjectArtifacts(options);
  const before = { ...options.initial };
  const paths = new Set([
    ...Object.keys(generated),
    REPOSITORY_FILES.CODEOWNERS,
    INSTALLER_WORKFLOW_PATH,
    ...Object.keys(options.prior?.artifacts ?? {}),
  ]);
  for (const path of paths) {
    if (!Object.hasOwn(before, path)) before[path] = await readArtifact(options.root, path);
  }
  if (options.prior) verifyOwnership(options.prior, before);
  const currentWorkflow = before[INSTALLER_WORKFLOW_PATH];
  const generatedWorkflow = pinnedValidationWorkflow(options.revision, options.registryVersion);
  if (currentWorkflow !== null && currentWorkflow !== generatedWorkflow)
    throw new Error("The existing grait.yml conflicts with the pinned installation workflow");
  const owners =
    before[REPOSITORY_FILES.CODEOWNERS] ??
    (await readArtifact(options.root, REPOSITORY_FILES.ROOT_CODEOWNERS)) ??
    (await readArtifact(options.root, REPOSITORY_FILES.DOCS_CODEOWNERS)) ??
    DEFAULT_CODEOWNERS;
  const existing = Object.fromEntries(
    Object.keys(generated)
      .filter((path) => before[path] !== null)
      .map((path) => [path, before[path]]),
  );
  const policy = await generateProjectArtifacts({ ...options, existing });
  return { before, policy, owners, generatedWorkflow };
}

/**
 * Builds the installation plan for the selected repository and harness.
 * @param {object} options - Validated installation inputs.
 * @param {object} prepared - Current artifacts and generated policy.
 * @param {object} config - Final workflow configuration.
 * @param {string} codeowners - Final CODEOWNERS content.
 * @returns {object} Planned artifact contents, changes, and installation record.
 */
function planFor(options, prepared, config, codeowners) {
  const artifacts = {
    ...prepared.policy,
    [WORKFLOW_CONFIG_FILE]: serialize(config),
    [REPOSITORY_FILES.CODEOWNERS]: codeowners,
    [INSTALLER_WORKFLOW_PATH]: prepared.generatedWorkflow,
  };
  const record = {
    schemaVersion: INSTALLATION_SCHEMA_VERSION,
    version: options.version,
    revision: options.revision,
    repository: options.repo,
    harness: options.harness,
    project: options.project,
    artifacts: Object.fromEntries(
      Object.entries(artifacts).map(([path, content]) => [path, artifactOwnership(path, content)]),
    ),
  };
  artifacts[INSTALLATION_FILE] = serialize(record);
  const changes = Object.keys(artifacts)
    .sort()
    .filter((path) => prepared.before[path] !== artifacts[path])
    .map((path) => ({
      path,
      before: prepared.before[path],
      after: artifacts[path],
    }));
  return { artifacts, changes, record };
}

/**
 * Determines which managed owners apply to the planned artifacts.
 * @param {object} options - Validated installation inputs.
 * @param {object} prepared - Prepared artifact contents.
 * @returns {string} Preserved or generated CODEOWNERS content.
 */
function plannedOwners(options, prepared) {
  return !options.prior && options.maintainers.length
    ? preserveCodeowners(prepared.owners, options.maintainers)
    : prepared.owners;
}

/**
 * Preview durable artifacts without provisioning or creating private state.
 * @param {object} input - Repository and package installation inputs.
 * @returns {Promise<object>} The installation preview and its planned changes.
 */
export async function planInstallation(input) {
  const root = await realpath(input.root);
  const { repo } = input;
  const store = await installerStore({ root, repo });
  const transaction = pendingArtifactTransaction(store, CLI_COMMANDS.INIT);
  if (transaction) {
    if (transaction.revision !== input.verifiedRevision)
      throw new Error("Retry the interrupted installation with --revision " + transaction.revision);
    return { pendingRecovery: true, repo: input.repo, revision: input.verifiedRevision };
  }
  const options = await installationInputs({ ...input, root });
  const prepared = await prepareArtifacts(options);
  return {
    ...planFor(options, prepared, options.config, plannedOwners(options, prepared)),
    repo,
    revision: options.revision,
  };
}

/**
 * Provision privately, then apply one complete set of durable artifacts.
 * @param {object} input - Accepted installation plan and provisioning inputs.
 * @returns {Promise<object>} Resulting artifact transaction plan.
 */
export async function installWorkflow(input) {
  const root = await realpath(input.root);
  const repo = input.repo;
  const provenance = await resolveInstallProvenance(input.revision, { requireInstalled: true });
  const { revision } = provenance;
  const store = await installerStore({ root, repo });
  const transaction = pendingArtifactTransaction(store, CLI_COMMANDS.INIT);
  if (Boolean(transaction) !== Boolean(input.pendingRecovery))
    throw new Error("Installation recovery state changed since preview. Retry the same command.");
  if (transaction?.revision && transaction.revision !== revision)
    throw new Error("Retry the interrupted installation with its recorded GRAIT Git revision.");
  await assertIntegrationBranch(root, input.defaultBranch);
  await store.acquire();
  try {
    if (transaction) await recoverArtifactTransaction({ root, store, transaction });
    const options = await installationInputs({
      ...input,
      root,
      verifiedRevision: revision,
      registryVersion: provenance.distribution === ciTarball ? provenance.version : undefined,
    });
    if (!sameLogin(options.repo, repo))
      throw new Error("The installation repository changed; review the preview and retry");
    const prepared = await prepareArtifacts(options);
    const existingOwners = plannedOwners(options, prepared);
    const preliminary = planFor(options, prepared, options.config, existingOwners);
    if (transaction) await input.onRecoveredPlan(preliminary);
    else assertExpectedChanges(input.preview, preliminary.changes);
    if (options.prior && !preliminary.changes.length) return preliminary;
    if (!options.prior) {
      store.state.initAnswers = {
        revision,
        harness: options.harness,
        maintainers: options.maintainers,
        ...(options.projectOwner ? { projectOwner: options.projectOwner } : {}),
        ...(options.projectNumber ? { projectNumber: options.projectNumber } : {}),
        project: options.project,
      };
      await store.save();
    }
    const { config, codeowners } = options.prior
      ? { config: options.config, codeowners: existingOwners }
      : await provision({ ...options, codeowners: prepared.owners, store });
    const result = planFor(options, prepared, config, codeowners);
    await applyArtifactTransaction({
      root,
      store,
      revision,
      operation: CLI_COMMANDS.INIT,
      artifacts: result.artifacts,
      changes: result.changes,
      onPlan: input.onPlan,
    });
    return result;
  } finally {
    await store.release();
  }
}
