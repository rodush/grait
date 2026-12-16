import { ciTarball } from "../scripts/lib/package-distribution.mjs";
import { realpath, rm } from "node:fs/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { sameLogin } from "../scripts/lib/policy.mjs";
import { command, confirm, withoutCredentials } from "../scripts/lib/setup-process.mjs";
import { hasPolicyMarker } from "../scripts/lib/naming.mjs";
import { readArtifact } from "./artifact-stage.mjs";
import {
  applyArtifactTransaction,
  assertExpectedChanges,
  pendingArtifactTransaction,
  recoverArtifactTransaction,
} from "./artifact-transaction.mjs";
import { renderInstallationPlan } from "./installation-plan.mjs";
import {
  artifactOwnership,
  installationPath,
  installerWorkflowPath,
  validateInstallation,
  validateTarget,
} from "./installation-record.mjs";
import {
  fetchInitRevision,
  installedProvenance,
  provenanceError,
  revisionPin,
} from "./installation-revision.mjs";
import { installerStore, privateStagingDirectory } from "./installer-services.mjs";
import { pinnedValidationWorkflow } from "./installer.mjs";
import { generateProjectArtifacts } from "./project-policy.mjs";
import { targetRoot } from "./runtime.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  ERROR_MESSAGES,
  WORKFLOW_CONFIG_FILE,
} from "../scripts/lib/constants.mjs";

/**
 * Runs the upgrade using the fetched target revision.
 * @param {object} options - Fetched upgrade inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.pin - Requested full or abbreviated Git revision.
 * @param {string[]} options.args - Upgrade arguments to forward.
 * @returns {Promise<number>} The upgrade process exit code.
 */
async function runFetchedUpgrade({ root, pin, args }) {
  const stage = await privateStagingDirectory(root, "grait-upgrade-");
  const env = withoutCredentials();
  try {
    let selected;
    try {
      selected = await fetchInitRevision({ stage, selector: pin });
    } catch (error) {
      throw new Error(
        `Cannot verify the fetched GRAIT package matches the requested Git revision ${pin}. ${error.message}`,
      );
    }
    const { cliPath } = selected;
    const { code } = await command(process.execPath, [cliPath, CLI_COMMANDS.UPGRADE, ...args], {
      cwd: root,
      env,
      interactive: true,
      allowFailure: true,
    });
    return code ?? 1;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/**
 * Builds the managed upgrade plan for the target project.
 * @param {object} options - Upgrade plan inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.repo - Bound owner/repository name.
 * @param {string} options.revision - Resolved full Git revision.
 * @param {string} options.version - Running package version.
 * @param {string|undefined} options.registryVersion - Exact CI-built registry release.
 * @returns {Promise<{artifacts: Object.<string, (string|null)>, changes: object[], current: object}>} Generated updates and the current installation record.
 */
async function buildUpgrade({ root, repo, revision, version, registryVersion }) {
  const { record, config, artifacts: before } = await validateInstallation(root);
  if (!sameLogin(record.repository, repo))
    throw new Error("Installation repository changed. Review the plan and retry.");
  validateTarget({ ...record, version });
  const { harness, project } = record;
  const options = { harness, project, version, config };
  const generated = await generateProjectArtifacts(options);
  for (const path of Object.keys(generated)) {
    if (Object.hasOwn(before, path)) continue;
    before[path] = await readArtifact(root, path);
    if (hasPolicyMarker(before[path] ?? ""))
      throw new Error(`Unrecorded GRAIT policy conflicts with the upgrade: ${path}`);
  }
  const existing = Object.fromEntries(
    Object.keys(generated)
      .filter((path) => before[path] !== null)
      .map((path) => [path, before[path]]),
  );
  const managed = await generateProjectArtifacts({ ...options, existing });
  const artifacts = {
    ...Object.fromEntries(Object.keys(record.artifacts).map((path) => [path, before[path]])),
    ...managed,
    [installerWorkflowPath]: pinnedValidationWorkflow(revision, registryVersion),
  };
  const upgraded = {
    ...record,
    revision,
    version,
    artifacts: Object.fromEntries(
      Object.entries(artifacts).map(([path, content]) => [path, artifactOwnership(path, content)]),
    ),
  };
  artifacts[installationPath] = isDeepStrictEqual(upgraded, record)
    ? before[installationPath]
    : `${JSON.stringify(upgraded, null, 2)}\n`;
  const changes = Object.keys(artifacts)
    .sort()
    .filter((path) => artifacts[path] !== before[path])
    .map((path) => ({
      path,
      before: before[path],
      after: artifacts[path],
    }));
  return { artifacts, changes, current: record };
}

/**
 * Runs the upgrade workflow for the selected revision.
 * @param {object} options - Upgrade command inputs.
 * @param {string[]} options.args - CLI arguments.
 * @param {string} options.cwd - Selected working directory.
 * @param {string} options.version - Running package version.
 * @returns {Promise<number>} The command exit code.
 */
export async function runUpgrade({ args, cwd, version }) {
  const { values } = parseArgs({
    args,
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean", short: "h" },
      [CLI_OPTIONS.PLAN]: { type: "boolean" },
      [CLI_OPTIONS.YES]: { type: "boolean" },
      [CLI_OPTIONS.SHOW_DIFF]: { type: "boolean" },
      [CLI_OPTIONS.REVISION]: { type: "string" },
    },
  });
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      "grait upgrade [--plan|--yes] [--show-diff] [--revision GIT_PIN]\nGRAIT upgrades to the running package's verified Git revision and version by default. Use --revision to select a full Git commit SHA or its 12-character prefix. GRAIT fetches and verifies the requested revision when needed. Plans show a summary by default. Add --show-diff to include the full artifact patch. Inspect the plan, then rerun without --plan to confirm or use --yes to apply it.",
    );
    return 0;
  }
  if (values[CLI_OPTIONS.PLAN] && values[CLI_OPTIONS.YES])
    throw new Error(ERROR_MESSAGES.PLAN_OR_YES);
  const pin =
    values[CLI_OPTIONS.REVISION] === undefined
      ? undefined
      : revisionPin(values[CLI_OPTIONS.REVISION]);
  const root = await realpath(await targetRoot(cwd));
  const provenance = await installedProvenance().catch(() => undefined);
  const revision = provenance?.revision;
  if (pin && !revision?.startsWith(pin)) return runFetchedUpgrade({ root, pin, args });
  if (!revision)
    throw provenanceError(
      "Cannot verify the running GRAIT package's Git revision. Reinstall the desired package version or use --revision with a full Git commit SHA or its 12-character prefix.",
    );
  const config = await readArtifact(root, WORKFLOW_CONFIG_FILE);
  const repo = config && JSON.parse(config).controllerRepository;
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error("Install GRAIT with a bound repository before upgrading");
  const input = {
    root,
    repo,
    revision,
    version,
    registryVersion: provenance.distribution === ciTarball ? provenance.version : undefined,
  };
  const store = await installerStore(input);
  const transaction = pendingArtifactTransaction(store, CLI_COMMANDS.UPGRADE);
  if (transaction && transaction.revision !== revision)
    throw new Error("Retry the interrupted upgrade with its recorded GRAIT Git revision");
  const preview = transaction ? null : await buildUpgrade(input);
  const display = {
    operation: CLI_COMMANDS.UPGRADE,
    version,
    revision,
    showDiff: values[CLI_OPTIONS.SHOW_DIFF],
  };
  console.log(
    transaction
      ? "An interrupted upgrade needs recovery. A confirmed retry will recover its journal before previewing the remaining changes."
      : renderInstallationPlan(preview, { ...display, current: preview.current }),
  );
  if (values[CLI_OPTIONS.PLAN] || (preview && !preview.changes.length)) return 0;
  await confirm(
    transaction
      ? "Recover the interrupted upgrade and preview the remaining changes?"
      : "Apply this upgrade plan?",
    values[CLI_OPTIONS.YES],
  );

  await store.acquire();
  try {
    if (transaction) await recoverArtifactTransaction({ root, store, transaction });
    const current = await buildUpgrade(input);
    if (transaction) {
      console.log(renderInstallationPlan(current, { ...display, current: current.current }));
      if (current.changes.length)
        await confirm("Apply this upgrade plan?", values[CLI_OPTIONS.YES]);
    } else assertExpectedChanges(preview.changes, current.changes);
    if (!current.changes.length) return 0;
    await applyArtifactTransaction({
      ...input,
      ...current,
      store,
      operation: CLI_COMMANDS.UPGRADE,
    });
  } finally {
    await store.release();
  }
  console.log(
    "Workflow upgraded. Review and commit the artifact and installation record changes together.",
  );
  return 0;
}
