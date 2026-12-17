import { ciTarball } from "../scripts/lib/package-distribution.mjs";
import { glob, realpath, rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import { preserveCodeowners } from "../scripts/lib/bootstrap.mjs";
import { validateConfig } from "../scripts/lib/policy.mjs";
import { confirm } from "../scripts/lib/setup-process.mjs";
import {
  applyArtifacts,
  readArtifact,
  recoverArtifacts,
  stageArtifacts,
} from "./artifact-stage.mjs";
import { renderInstallationPlan } from "./installation-plan.mjs";
import {
  artifactOwnership,
  readInstallation,
  validateInstallation,
  validateTarget,
} from "./installation-record.mjs";
import { resolveInstallProvenance } from "./installation-revision.mjs";
import { installerStore, privateStagingDirectory } from "./installer-services.mjs";
import { pinnedValidationWorkflow } from "./installer.mjs";
import {
  indexedFiles,
  isLegacyScaffold,
  legacyValidationWorkflow,
  loadLegacyTemplate,
  retainedLegacyReferences,
  validateLegacyRevision,
  verifiedTemplateFile,
} from "./legacy-template.mjs";
import { generateProjectArtifacts } from "./project-policy.mjs";
import { targetRoot } from "./runtime.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  INSTALLATION_FILE,
  INSTALLATION_SCHEMA_VERSION,
  INSTALLER_WORKFLOW_PATH,
  REPOSITORY_FILES,
  WORKFLOW_CONFIG_FILE,
} from "../scripts/lib/constants.mjs";
import { hasPolicyMarker } from "../scripts/lib/naming.mjs";

/** Command-line options that only `migrate` accepts. */
const MIGRATE_OPTIONS = Object.freeze({ LEGACY_REVISION: "legacy-revision" });

/**
 * Checks whether project scripts invoke the legacy tooling.
 * @param {string} source - Package script text to inspect.
 * @returns {string[]} Script names invoked by npm commands.
 */
function npmScriptsInvoked(source) {
  return Array.from(
    source.matchAll(
      /\bnpm[ \t]+(?:(?:run(?:-script)?)[ \t]+([\w:.-]+)|(test|start|stop|restart)\b)/g,
    ),
    ([, runScript, lifecycleScript]) => runScript ?? lifecycleScript,
  );
}

/**
 * Ensures the stock CI workflow runs only template checks.
 * @param {object} options - CI workflow validation inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.workflow - Pinned workflow contents.
 * @param {object} options.template - Legacy template metadata.
 * @param {Map<string, object>} options.indexed - Current Git index metadata.
 * @param {string|null} options.manifest - Current package manifest text.
 * @returns {Promise<void>} Resolves when the workflow only runs template checks.
 */
async function assertStockCiRunsOnlyTemplateChecks({
  root,
  workflow,
  template,
  indexed,
  manifest,
}) {
  if (manifest === null) return;
  const scriptNames = new Set(npmScriptsInvoked(workflow));
  if (!scriptNames.size) return;
  const templateScripts =
    (template.manifestContents && JSON.parse(template.manifestContents)?.scripts) || {};
  const applicationScripts = JSON.parse(manifest)?.scripts || {};
  const remediation =
    "Move the application checks to a dedicated workflow and retire the stock workflow before migrating.";
  for (const name of scriptNames) {
    const invocation = ["test", "start", "stop", "restart"].includes(name)
      ? `npm ${name}`
      : `npm run ${name}`;
    for (const command of [`pre${name}`, name, `post${name}`]) {
      const value = applicationScripts[command];
      if (typeof value !== "string") continue;
      if (value !== templateScripts[command])
        throw new Error(
          `The stock workflow ${legacyValidationWorkflow} runs ${invocation} with a customized package.json script (${command}). ${remediation}`,
        );
      // An inherited Node test command can select project tests even when its text is stock.
      const selection = value.match(
        /^node[ \t]+--test(?:[ \t]+--[\w-]+(?:=[\w-]+)?)*[ \t]+((?:\.\/)?tests\/[\w.*?/-]+(?:[ \t]+(?:\.\/)?tests\/[\w.*?/-]+)*)$/,
      );
      if (selection) {
        const patterns = selection[1].split(/[ \t]+/).map((path) => path.replace(/^\.\//, ""));
        if (patterns.some((path) => path.split("/").includes("..")))
          throw new Error(
            `Could not verify test paths selected by ${invocation} in ${legacyValidationWorkflow}. ${remediation}`,
          );
        for await (const path of glob(patterns, { cwd: root })) {
          const templateTest = await verifiedTemplateFile(
            root,
            path,
            template.files.get(path),
            indexed.get(path),
          );
          if (!templateTest)
            throw new Error(
              `The stock workflow ${legacyValidationWorkflow} runs ${invocation}, which selects application test ${JSON.stringify(path)}. ${remediation}`,
            );
        }
      }
      for (const nested of npmScriptsInvoked(value)) scriptNames.add(nested);
    }
  }
}

/**
 * Builds the set of project changes needed for migration.
 * @param {object} options - Migration inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.config - Current workflow configuration text.
 * @param {string} options.repo - Bound owner/repository name.
 * @param {string} options.harness - Selected supported harness.
 * @param {string[]} options.maintainers - Configured GitHub maintainers.
 * @param {object} options.runner - Configured application test runner.
 * @param {string} options.version - Running package version.
 * @param {string} options.revision - New pinned GRAIT revision.
 * @param {string|undefined} options.registryVersion - Exact CI-built registry release.
 * @param {object} options.template - Fetched legacy template.
 * @returns {Promise<object>} Planned artifacts, changes, and retained-file findings.
 */
async function migrationPlan({
  root,
  config,
  repo,
  harness,
  maintainers,
  runner,
  version,
  revision,
  registryVersion,
  template,
}) {
  if (await readInstallation(root)) {
    const { record } = await validateInstallation(root);
    if (record.revision !== revision || record.version !== version)
      throw new Error(
        "GRAIT is already installed. Use grait upgrade to change its pinned revision",
      );
    return { changes: [], retained: [], references: [] };
  }
  if ((await readArtifact(root, WORKFLOW_CONFIG_FILE)) !== config)
    throw new Error("Workflow configuration changed during migration. Review the plan and retry");

  const project = {};
  const options = { harness, version, project, config: JSON.parse(config) };
  const generated = await generateProjectArtifacts(options);
  const indexed = await indexedFiles(root);
  const before = { [WORKFLOW_CONFIG_FILE]: config, [INSTALLATION_FILE]: null };
  const existing = {};
  const replaced = [];
  for (const path of Object.keys(generated)) {
    before[path] = await readArtifact(root, path);
    const stock = await verifiedTemplateFile(
      root,
      path,
      template.files.get(path),
      indexed.get(path),
    );
    if (before[path] === null) continue;
    if (path === REPOSITORY_FILES.CODEX_CONFIG || stock?.content !== before[path])
      existing[path] = before[path];
    else replaced.push(path);
  }

  before[REPOSITORY_FILES.CODEOWNERS] = await readArtifact(root, REPOSITORY_FILES.CODEOWNERS);
  let owners =
    before[REPOSITORY_FILES.CODEOWNERS] ??
    (await readArtifact(root, REPOSITORY_FILES.ROOT_CODEOWNERS)) ??
    (await readArtifact(root, REPOSITORY_FILES.DOCS_CODEOWNERS));
  if (owners === null) {
    if (!maintainers.length || maintainers.some((login) => !/^[a-z0-9-]+$/i.test(login)))
      throw new Error("Configure human CODEOWNERS before migrating this template");
    owners = preserveCodeowners("", maintainers);
  }

  before[INSTALLER_WORKFLOW_PATH] = await readArtifact(root, INSTALLER_WORKFLOW_PATH);
  const workflow = pinnedValidationWorkflow(revision, registryVersion);
  if (before[INSTALLER_WORKFLOW_PATH] !== null && before[INSTALLER_WORKFLOW_PATH] !== workflow)
    throw new Error("The existing .github/workflows/grait.yml conflicts with the pinned workflow");

  const policy = await generateProjectArtifacts({ ...options, existing });
  for (const [path, content] of Object.entries(existing)) {
    if (hasPolicyMarker(content) && policy[path] !== content)
      throw new Error(`Existing managed policy cannot be verified for migration: ${path}`);
  }
  const artifacts = {
    ...policy,
    [WORKFLOW_CONFIG_FILE]: config,
    [REPOSITORY_FILES.CODEOWNERS]: owners,
    [INSTALLER_WORKFLOW_PATH]: workflow,
  };
  const record = {
    schemaVersion: INSTALLATION_SCHEMA_VERSION,
    version,
    revision,
    repository: repo,
    harness,
    project,
    artifacts: Object.fromEntries(
      Object.entries(artifacts).map(([path, content]) => [path, artifactOwnership(path, content)]),
    ),
  };
  artifacts[INSTALLATION_FILE] = `${JSON.stringify(record, null, 2)}\n`;

  const retained = [];
  const removable = new Map();
  for (const [path, entry] of template.files) {
    if (!isLegacyScaffold(path) || Object.hasOwn(artifacts, path)) continue;
    const stock = await verifiedTemplateFile(root, path, entry, indexed.get(path));
    if (!stock) {
      if (indexed.has(path)) retained.push(path);
      continue;
    }
    removable.set(path, stock);
  }
  const stockCi = removable.get(legacyValidationWorkflow);
  if (stockCi)
    await assertStockCiRunsOnlyTemplateChecks({
      root,
      workflow: stockCi.content,
      template,
      indexed,
      manifest: await readArtifact(root, "package.json"),
    });
  const runnerArgs = [runner?.install, runner?.command].filter(Array.isArray).flat();
  /**
   * Finds retained files and runner arguments that still reference a legacy path.
   * @param {string[]} paths Legacy paths being checked.
   * @param {string[]} superseded Paths that can be excluded from the search.
   * @returns {Promise<string[]>} Retained files containing references, including the workflow config when its runner refers to one.
   */
  const findReferences = async (paths, superseded) => {
    // The workflow config also lists paths for policy and permissions. Only its
    // actual runner commands make a legacy file an execution dependency.
    const references = await retainedLegacyReferences(root, paths, [
      WORKFLOW_CONFIG_FILE,
      ...superseded,
    ]);
    if (
      runnerArgs.some((arg) => typeof arg === "string" && paths.some((path) => arg.includes(path)))
    )
      references.push(WORKFLOW_CONFIG_FILE);
    return references;
  };
  const candidates = [...removable.keys()];
  const references = await findReferences(candidates, [...replaced, ...candidates]);
  if (references.length && removable.has(legacyValidationWorkflow)) {
    const workflowReferences = await findReferences(
      [legacyValidationWorkflow],
      [...replaced, legacyValidationWorkflow],
    );
    if (workflowReferences.length)
      throw new Error(
        `Update references to ${legacyValidationWorkflow} before migrating (${workflowReferences.join(", ")}). See the installation guide for the required-check transition.`,
      );
  }
  // Keep the whole tooling group when retained project code uses an entry point.
  // Legacy scripts can import one another or load supporting config at runtime.
  for (const [path, stock] of removable) {
    if (references.length && path !== legacyValidationWorkflow) continue;
    before[path] = stock.content;
    artifacts[path] = null;
  }
  const changes = Object.keys(artifacts)
    .sort()
    .filter((path) => before[path] !== artifacts[path])
    .map((path) => ({
      path,
      before: before[path],
      after: artifacts[path],
      mode: removable.get(path)?.mode,
    }));
  return { artifacts, changes, retained, references };
}

/**
 * Prints the migration plan for operator review.
 * @param {object} plan - Migration preview containing changes and retained-file findings.
 * @param {object} display - Operation metadata and patch display preference.
 * @returns {void} Writes the plan to standard output.
 */
function printPlan(plan, display) {
  console.log(renderInstallationPlan(plan, display));
  if (plan.references.length)
    console.log(
      `Retained legacy tooling referenced by project files:\n${plan.references.join("\n")}`,
    );
  if (plan.retained.length)
    console.log(
      `Retained legacy files that differ from the pinned template:\n${plan.retained.join("\n")}`,
    );
}

/**
 * Confirms the migration changes match the accepted plan.
 * @param {object[]} expected - Changes accepted during preview.
 * @param {object[]} actual - Changes produced by the current migration plan.
 * @returns {void} Throws when the changes differ from the accepted plan.
 */
function assertSameChanges(expected, actual) {
  if (
    expected.length !== actual.length ||
    expected.some(({ path, before, after, mode }, index) => {
      const change = actual[index];
      return (
        path !== change.path ||
        before !== change.before ||
        after !== change.after ||
        (mode !== undefined && mode !== change.mode)
      );
    })
  )
    throw new Error("Project artifacts changed since preview. Review the plan and retry");
}

/**
 * Removes the completed artifact transaction record.
 * @param {object} store - Setup state store.
 * @param {object} transaction - Migration transaction checkpoint.
 * @returns {Promise<void>} Resolves after the checkpoint and staging directory are removed.
 */
async function clearTransaction(store, transaction) {
  delete store.state.artifactTransaction;
  try {
    await store.save();
  } catch (error) {
    store.state.artifactTransaction = transaction;
    throw error;
  }
  await rm(transaction.directory, { recursive: true, force: true });
}

/**
 * Applies the validated migration changes to the target repository.
 * @param {object} options - Migration transaction inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.revision - New pinned GRAIT revision.
 * @param {string} options.legacyRevision - Pinned legacy template revision.
 * @param {object} options.store - Setup state store.
 * @param {object} options.plan - Validated migration plan.
 * @returns {Promise<void>} Resolves after the artifacts have been applied.
 */
async function applyMigration({ root, revision, legacyRevision, store, plan }) {
  const directory = await privateStagingDirectory(root, "grait-artifacts-");
  try {
    const staged = await stageArtifacts({
      root,
      artifacts: plan.artifacts,
      stateDirectory: directory,
    });
    assertSameChanges(plan.changes, staged.changes);
    const transaction = {
      operation: CLI_COMMANDS.MIGRATE,
      directory,
      id: staged.id,
      revision,
      legacyRevision,
    };
    store.state.artifactTransaction = transaction;
    await store.save();
    await applyArtifacts({ root, stateDirectory: directory, id: staged.id });
    await clearTransaction(store, transaction);
  } finally {
    if (!store.state.artifactTransaction) await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Runs the legacy repository migration workflow.
 * @param {object} options - Migration command inputs.
 * @param {string[]} options.args - CLI arguments.
 * @param {string} options.cwd - Selected working directory.
 * @param {string} options.version - Running package version.
 * @returns {Promise<number>} The command exit code.
 */
export async function runMigration({ args, cwd, version }) {
  const { values } = parseArgs({
    args,
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean", short: "h" },
      [CLI_OPTIONS.PLAN]: { type: "boolean" },
      [CLI_OPTIONS.YES]: { type: "boolean" },
      [CLI_OPTIONS.SHOW_DIFF]: { type: "boolean" },
      [CLI_OPTIONS.REVISION]: { type: "string" },
      [MIGRATE_OPTIONS.LEGACY_REVISION]: { type: "string" },
    },
  });
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      "grait migrate [--plan|--yes] [--show-diff] --revision GIT_PIN --legacy-revision TEMPLATE_SHA\nPreview migration of a configured template repository. Run the prebuilt package for GIT_PIN and use the full SHA of the original GRAIT template commit. Plans show a summary by default. Add --show-diff to include the full artifact patch when previewing or applying. Review the plan, then rerun without --plan or use --yes to apply it.",
    );
    return 0;
  }
  if (values[CLI_OPTIONS.PLAN] && values[CLI_OPTIONS.YES])
    throw new Error("Choose either --plan or --yes");
  const legacyRevision = validateLegacyRevision(values[MIGRATE_OPTIONS.LEGACY_REVISION]);
  const provenance = await resolveInstallProvenance(values[CLI_OPTIONS.REVISION], {
    requireInstalled: true,
  });
  const { revision } = provenance;
  const root = await realpath(await targetRoot(cwd));
  const config = await readArtifact(root, WORKFLOW_CONFIG_FILE);
  if (config === null)
    throw new Error(`A configured template repository needs ${WORKFLOW_CONFIG_FILE}`);
  const {
    controllerRepository: repo,
    engine: harness,
    humanOperators: maintainers = [],
    tdd,
  } = validateConfig(JSON.parse(config));
  validateTarget({ repository: repo, harness, version });

  const store = await installerStore({ root, repo });
  const transaction = store.state.artifactTransaction;
  if (transaction && transaction.operation !== CLI_COMMANDS.MIGRATE)
    throw new Error(
      `An artifact operation is interrupted. Finish grait ${transaction.operation ?? CLI_COMMANDS.INIT} before migrating`,
    );
  if (
    transaction &&
    (transaction.revision !== revision || transaction.legacyRevision !== legacyRevision)
  )
    throw new Error(
      "Retry the interrupted migration with its original package and template Git pins",
    );

  if (transaction && values[CLI_OPTIONS.PLAN]) {
    console.log(
      "An interrupted migration needs recovery. A confirmed retry will recover its journal before previewing the remaining changes.",
    );
    return 0;
  }
  const template = await loadLegacyTemplate(root, legacyRevision);
  const inputs = {
    root,
    config,
    repo,
    harness,
    maintainers,
    runner: tdd?.runner,
    version,
    revision,
    registryVersion: provenance.distribution === ciTarball ? provenance.version : undefined,
    template,
  };
  const preview = transaction ? null : await migrationPlan(inputs);
  const display = {
    operation: CLI_COMMANDS.MIGRATE,
    version,
    revision,
    legacyRevision,
    showDiff: values[CLI_OPTIONS.SHOW_DIFF],
  };
  if (preview) printPlan(preview, display);
  if (values[CLI_OPTIONS.PLAN] || (preview && !preview.changes.length)) return 0;
  await confirm(
    transaction
      ? "Recover the interrupted migration and preview the remaining changes?"
      : "Apply this migration plan?",
    values[CLI_OPTIONS.YES],
  );
  await store.acquire();
  try {
    if (transaction) {
      await recoverArtifacts({ root, stateDirectory: transaction.directory, id: transaction.id });
      await clearTransaction(store, transaction);
    }
    const plan = await migrationPlan(inputs);
    if (preview) assertSameChanges(preview.changes, plan.changes);
    else {
      printPlan(plan, display);
      if (plan.changes.length) await confirm("Apply this migration plan?", values[CLI_OPTIONS.YES]);
    }
    if (!plan.changes.length) return 0;
    await applyMigration({ root, revision, legacyRevision, store, plan });
  } finally {
    await store.release();
  }
  console.log("Migration applied. Review and commit the complete artifact changes together.");
  return 0;
}
