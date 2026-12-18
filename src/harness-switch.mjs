import { realpath } from "node:fs/promises";
import { parseArgs } from "node:util";
import { GitHub } from "../scripts/lib/github.mjs";
import { humanToken, publishingVariableMap } from "../scripts/lib/local-auth.mjs";
import { Project } from "../scripts/lib/project.mjs";
import { validateConfig } from "../scripts/lib/policy.mjs";
import { validateCarryOverProfiles } from "../scripts/lib/role-profiles.mjs";
import { SetupState } from "../scripts/lib/setup-state.mjs";
import { confirm } from "../scripts/lib/setup-process.mjs";
import { readArtifact } from "./artifact-stage.mjs";
import {
  applyArtifactTransaction,
  assertExpectedChanges,
  pendingArtifactTransaction,
  recoverArtifactTransaction,
} from "./artifact-transaction.mjs";
import { requireHarnessReady } from "./harness-readiness.mjs";
import { MIGRATE_FIRST_MESSAGE, readInstalledHarness } from "./harness-info.mjs";
import { renderInstallationPlan } from "./installation-plan.mjs";
import { artifactOwnership, readInstallation } from "./installation-record.mjs";
import { installedProvenance } from "./installation-revision.mjs";
import { installerStore } from "./installer-services.mjs";
import { generateProjectArtifacts } from "./project-policy.mjs";
import { targetRoot } from "./runtime.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  HARNESS_CHOICES,
  HARNESS_SUBCOMMANDS,
  INSTALLATION_FILE,
  REPOSITORY_FILES,
  REPOSITORY_VARIABLES,
  SUPPORTED_HARNESSES,
  WORKFLOW_CONFIG_FILE,
} from "../scripts/lib/constants.mjs";

/** Follow-up steps printed after a switch, as the operator completes them outside this command. */
const FOLLOW_UP_STEPS = [
  "1. Review and commit the changed files together, push the branch, and open a configuration PR for a human to merge.",
  "2. After the merge and a passing default-branch validation, rerun grait activate.",
  "3. Start a new session in the new harness; the current session still uses the previous one.",
].join("\n");

/**
 * Describes where a switch is refused because the installed package is not the recorded one.
 * @param {string} reason - What differs from the installation record.
 * @returns {Error} Error that points to `grait upgrade`.
 */
function packageMismatchError(reason) {
  return new Error(
    `${reason} A harness switch changes only the harness. Run grait ${CLI_COMMANDS.UPGRADE} first, or run the pinned GRAIT release recorded in ${INSTALLATION_FILE}.`,
  );
}

/**
 * Requires the running package to be the one recorded by the installation.
 * @param {object} record - Recorded installation.
 * @param {string} version - Running package version.
 * @returns {Promise<{revision: string}>} Verified running provenance.
 * @throws {Error} When the version or Git revision differs from the record.
 */
async function requireRecordedPackage(record, version) {
  const provenance = await installedProvenance().catch(() => undefined);
  if (!provenance?.revision)
    throw packageMismatchError("Cannot verify the running GRAIT package's Git revision.");
  if (record.version !== version || record.revision !== provenance.revision)
    throw packageMismatchError(
      `The running GRAIT ${version} (${provenance.revision}) differs from the installed ${record.version} (${record.revision}).`,
    );
  return provenance;
}

/**
 * Lists stories that the Project reports as claimed for the repository.
 * @param {object} config - Validated workflow configuration.
 * @returns {Promise<string[]>} Names of claimed issues.
 */
async function remoteClaims(config) {
  const repo = config.controllerRepository;
  const api = new GitHub(await humanToken());
  const variables = publishingVariableMap(
    await api.list(`repos/${repo}/actions/variables`, "variables"),
  );
  const projectId = variables.get(REPOSITORY_VARIABLES.PROJECT_ID);
  if (!projectId) throw new Error("The repository has no recorded Project binding");
  const project = await new Project(
    new GitHub(process.env.PROJECT_TOKEN || (await humanToken())),
    projectId,
    config.statuses,
  ).load();
  const claimedStatuses = [config.statuses.inProgress, config.statuses.review];
  return project.items
    .filter(
      (item) =>
        !item.isArchived &&
        item.content?.repository?.nameWithOwner.toLowerCase() === repo.toLowerCase() &&
        claimedStatuses.includes(item.status),
    )
    .map((item) => `issue #${item.content.number} is ${item.status}`);
}

/**
 * Collects the in-flight work that prevents a harness switch.
 * @param {object} config - Validated workflow configuration.
 * @param {SetupState} store - Local setup state of the repository.
 * @returns {Promise<string[]>} Human-readable blockers; empty when the switch may proceed.
 */
async function inFlightWork(config, store) {
  const blockers = (await store.reservedIssues()).map(
    (issue) => `issue #${issue} holds a worker or reviewer reservation`,
  );
  if (store.state.enabled) {
    try {
      blockers.push(...(await remoteClaims(config)));
    } catch (error) {
      blockers.push(
        `active claims cannot be verified for this activated installation (${error.message})`,
      );
    }
  }
  return blockers;
}

/** Files that mix GRAIT's managed block with the user's own text, so a switch keeps the text around the block. */
const SHARED_FILES = new Set([
  REPOSITORY_FILES.CLAUDE_INSTRUCTIONS,
  REPOSITORY_FILES.COPILOT_INSTRUCTIONS,
  REPOSITORY_FILES.CODEX_CONFIG,
]);

/** Paths that follow from the regenerated harness files, so a plan lists them last. */
const RECORD_PATHS = [INSTALLATION_FILE, WORKFLOW_CONFIG_FILE];

/**
 * Orders a plan so regenerated harness files come before the configuration and installation record.
 * @param {{changes: object[]}} plan - Planned changes.
 * @returns {{changes: object[]}} The plan with record paths last.
 */
function listRecordPathsLast({ changes }) {
  const isRecordPath = ({ path }) => RECORD_PATHS.includes(path);
  const byRecordOrder = (first, second) =>
    RECORD_PATHS.indexOf(first.path) - RECORD_PATHS.indexOf(second.path);
  return {
    changes: [
      ...changes.filter((change) => !isRecordPath(change)),
      ...changes.filter(isRecordPath).sort(byRecordOrder),
    ],
  };
}

/**
 * Builds the artifact plan for switching to the target harness. Nothing is removed: the target harness's files are generated or regenerated, and every other recorded file keeps its content.
 * @param {object} options - Plan inputs.
 * @param {string} options.root - Target repository root.
 * @param {string} options.target - Harness to switch to.
 * @returns {Promise<{artifacts: Object.<string, (string|null)>, changes: object[], current: object}>} Planned artifacts, changes, and the current record.
 */
async function buildHarnessSwitch({ root, target }) {
  const { record, config } = await readInstalledHarness(root);
  const { project, version } = record;
  const targetConfig = { ...config, engine: target };
  validateCarryOverProfiles(targetConfig, target);
  validateConfig(targetConfig);
  const options = { harness: target, project, version, config: targetConfig };
  const before = {};
  for (const path of Object.keys(record.artifacts)) before[path] = await readArtifact(root, path);
  const existing = {};
  for (const path of Object.keys(await generateProjectArtifacts(options))) {
    before[path] ??= await readArtifact(root, path);
    if (before[path] !== null && SHARED_FILES.has(path)) existing[path] = before[path];
  }
  const generated = await generateProjectArtifacts({ ...options, existing });
  // The shared AGENTS.md carries no harness-specific content, so a switch never rewrites it.
  delete generated[REPOSITORY_FILES.AGENTS_INSTRUCTIONS];
  const configText = `${JSON.stringify({ ...JSON.parse(before[WORKFLOW_CONFIG_FILE]), engine: target }, null, 2)}\n`;
  const artifacts = { ...before, ...generated, [WORKFLOW_CONFIG_FILE]: configText };
  // Ownership is recomputed only for rewritten paths; other entries stay as recorded so earlier drift remains reportable.
  const rewrittenPaths = new Set([...Object.keys(generated), WORKFLOW_CONFIG_FILE]);
  const switched = {
    ...record,
    harness: target,
    artifacts: {
      ...record.artifacts,
      ...Object.fromEntries(
        [...rewrittenPaths]
          .filter((path) => artifacts[path] !== null)
          .map((path) => [path, artifactOwnership(path, artifacts[path])]),
      ),
    },
  };
  before[INSTALLATION_FILE] = await readArtifact(root, INSTALLATION_FILE);
  artifacts[INSTALLATION_FILE] = `${JSON.stringify(switched, null, 2)}\n`;
  const changes = Object.keys(artifacts)
    .sort()
    .filter((path) => artifacts[path] !== before[path])
    .map((path) => ({ path, before: before[path], after: artifacts[path] }));
  return { artifacts, changes, current: record };
}

/**
 * Parses and validates the `grait harness switch` arguments.
 * @param {string[]} args - Arguments after `grait harness switch`.
 * @returns {{values: object, target: string|undefined}} Parsed options and the requested harness.
 * @throws {Error} For an invalid option combination or harness name.
 */
function parseSwitchArguments(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean", short: "h" },
      [CLI_OPTIONS.PLAN]: { type: "boolean" },
      [CLI_OPTIONS.YES]: { type: "boolean" },
      [CLI_OPTIONS.SHOW_DIFF]: { type: "boolean" },
      [CLI_OPTIONS.REVISION]: { type: "string" },
    },
  });
  if (values[CLI_OPTIONS.HELP]) return { values };
  if (values[CLI_OPTIONS.REVISION] !== undefined)
    throw new Error(
      `A harness switch takes no --${CLI_OPTIONS.REVISION}. Use grait ${CLI_COMMANDS.UPGRADE} to change the pinned revision or version.`,
    );
  if (values[CLI_OPTIONS.PLAN] && values[CLI_OPTIONS.YES])
    throw new Error("Choose either --plan or --yes");
  const [target, ...extra] = positionals;
  if (!SUPPORTED_HARNESSES.includes(target) || extra.length)
    throw new Error(
      `Choose one harness to switch to: ${HARNESS_CHOICES} (grait ${CLI_COMMANDS.HARNESS} ${HARNESS_SUBCOMMANDS.SWITCH} NAME)`,
    );
  return { values, target };
}

/**
 * Switches the installed harness through one recoverable artifact transaction.
 * @param {object} options - Command inputs.
 * @param {string[]} options.args - Arguments after `grait harness switch`.
 * @param {string} options.cwd - Selected working directory.
 * @param {string} options.version - Running package version.
 * @returns {Promise<number>} The command exit code.
 */
export async function runHarnessSwitch({ args, cwd, version }) {
  const { values, target } = parseSwitchArguments(args);
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      `grait ${CLI_COMMANDS.HARNESS} ${HARNESS_SUBCOMMANDS.SWITCH} codex|claude|copilot [--plan|--yes] [--show-diff]\nSwitch the installed harness only: it takes no --revision and needs the GRAIT version and revision the installation recorded. Plans show the current and target harness and the added and changed paths without writing. Add --show-diff to include the full artifact patch. Inspect the plan, then rerun without --plan to confirm or use --yes to apply it.`,
    );
    return 0;
  }
  const root = await realpath(await targetRoot(cwd));
  const installation = await readInstallation(root);
  if (!installation) throw new Error(MIGRATE_FIRST_MESSAGE);
  const { record } = installation;
  if (record.harness === target) {
    console.log(`The installation already uses the ${target} harness. Nothing to change.`);
    return 0;
  }
  const { revision } = await requireRecordedPackage(record, version);
  const input = { root, repo: record.repository, target };
  const store = await installerStore(input);
  const transaction = pendingArtifactTransaction(store, CLI_COMMANDS.HARNESS_SWITCH);
  if (transaction && transaction.revision !== revision)
    throw new Error("Retry the interrupted harness switch with its recorded GRAIT Git revision");
  const preview = transaction ? null : await buildHarnessSwitch(input);
  const display = {
    operation: `${CLI_COMMANDS.HARNESS} ${HARNESS_SUBCOMMANDS.SWITCH}`,
    version,
    revision,
    harness: { current: record.harness, target },
    showDiff: values[CLI_OPTIONS.SHOW_DIFF],
  };
  const render = (plan) =>
    renderInstallationPlan(listRecordPathsLast(plan), { ...display, current: plan.current });
  console.log(
    transaction
      ? "An interrupted harness switch needs recovery. A confirmed retry will recover its journal before previewing the remaining changes."
      : render(preview),
  );
  const { config } = await readInstalledHarness(root);
  const blockers = await inFlightWork(config, store);
  if (values[CLI_OPTIONS.PLAN]) {
    if (blockers.length) console.log(`\nBlocked: ${blockers.join("; ")}.`);
    return 0;
  }
  if (blockers.length) throw blockedError(blockers);
  if (preview && !preview.changes.length) return 0;
  await confirm(
    transaction
      ? "Recover the interrupted harness switch and preview the remaining changes?"
      : "Apply this harness switch plan?",
    values[CLI_OPTIONS.YES],
  );
  await requireHarnessReady(target);

  await store.acquire();
  try {
    if (transaction) await recoverArtifactTransaction({ root, store, transaction });
    const lockedBlockers = await inFlightWork(config, store);
    if (lockedBlockers.length) throw blockedError(lockedBlockers);
    const current = await buildHarnessSwitch(input);
    if (transaction) {
      console.log(render(current));
      if (current.changes.length)
        await confirm("Apply this harness switch plan?", values[CLI_OPTIONS.YES]);
    } else assertExpectedChanges(preview.changes, current.changes);
    if (!current.changes.length) return 0;
    await applyArtifactTransaction({
      ...input,
      ...current,
      revision,
      store,
      operation: CLI_COMMANDS.HARNESS_SWITCH,
    });
  } finally {
    await store.release();
  }
  console.log(
    `Harness switched to ${target}. Review and commit the changes together.\n${FOLLOW_UP_STEPS}`,
  );
  return 0;
}

/**
 * Builds the refusal for in-flight work.
 * @param {string[]} blockers - Named claims and reservations.
 * @returns {Error} Error that names every blocker.
 */
function blockedError(blockers) {
  return new Error(
    `Cannot switch the harness while work is in flight: ${blockers.join("; ")}. Finish or release it, then retry. --plan stays available.`,
  );
}
