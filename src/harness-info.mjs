import { realpath } from "node:fs/promises";
import { parseArgs } from "node:util";
import { validateConfig } from "../scripts/lib/policy.mjs";
import { resolveRoleProfile, workflowRoles } from "../scripts/lib/role-profiles.mjs";
import { readArtifact } from "./artifact-stage.mjs";
import { inspectHarnessCli } from "./harness-readiness.mjs";
import { readInstallation } from "./installation-record.mjs";
import { generateProjectArtifacts } from "./project-policy.mjs";
import { targetRoot } from "./runtime.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  HARNESS_SUBCOMMANDS,
  INSTALLATION_FILE,
  WORKFLOW_CONFIG_FILE,
} from "../scripts/lib/constants.mjs";

/** Wording for a profile value the harness chooses itself. */
const HARNESS_DEFAULT = "harness default";

/** Message that points a checkout without an installation record to its migration. */
export const MIGRATE_FIRST_MESSAGE = `No GRAIT installation record found at ${INSTALLATION_FILE}. Run grait ${CLI_COMMANDS.MIGRATE} for a template checkout, or grait ${CLI_COMMANDS.INIT} for a new repository.`;

/**
 * Reads the installation record and workflow configuration without writing anything.
 * @param {string} root - Target repository root.
 * @returns {Promise<{record: object, config: object}>} Recorded installation and validated workflow configuration.
 * @throws {Error} When the installation record or configuration is absent.
 */
export async function readInstalledHarness(root) {
  const installation = await readInstallation(root);
  const configText = await readArtifact(root, WORKFLOW_CONFIG_FILE);
  if (!installation || configText === null) throw new Error(MIGRATE_FIRST_MESSAGE);
  return { record: installation.record, config: validateConfig(JSON.parse(configText)) };
}

/**
 * Summarizes the selected harness for the operator.
 * @param {object} options - Installed harness details.
 * @param {string[]} options.paths - Managed paths of the active harness.
 * @param {object} options.config - Validated workflow configuration.
 * @param {{available: boolean, ready: boolean, detail: string}} options.cli - Inspected harness CLI.
 * @returns {string} Report text.
 */
function renderHarnessInfo({ config, cli, paths }) {
  const harness = config.engine;
  const readiness = cli.ready
    ? "available, ready"
    : cli.available
      ? `available, not ready: ${cli.detail}`
      : `not available: ${cli.detail}`;
  const profiles = workflowRoles.map((role) => {
    const { model, reasoning } = resolveRoleProfile(config, harness, role);
    return `  ${role}: model ${model ?? HARNESS_DEFAULT}, reasoning ${reasoning ?? HARNESS_DEFAULT}`;
  });
  return [
    "GRAIT harness",
    `  Selected harness: ${harness}`,
    `  ${harness} CLI: ${readiness}`,
    "Role profiles:",
    ...profiles,
    "Managed paths:",
    ...paths.map((path) => `  ${path}`),
  ].join("\n");
}

/**
 * Prints a read-only summary of the installed harness.
 * @param {object} options - Command inputs.
 * @param {string[]} options.args - Arguments after `grait harness info`.
 * @param {string} options.cwd - Selected working directory.
 * @returns {Promise<number>} The command exit code.
 */
export async function runHarnessInfo({ args, cwd }) {
  const { values } = parseArgs({
    args,
    options: { [CLI_OPTIONS.HELP]: { type: "boolean", short: "h" } },
  });
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      `grait harness ${HARNESS_SUBCOMMANDS.INFO}\nShow the active harness, CLI readiness, role profiles, and managed paths. Reads only; changes nothing.`,
    );
    return 0;
  }
  const root = await realpath(await targetRoot(cwd));
  const { record, config } = await readInstalledHarness(root);
  const cli = await inspectHarnessCli(config.engine);
  const generated = await generateProjectArtifacts({
    harness: config.engine,
    project: record.project,
    version: record.version,
    config,
  });
  const paths = Object.keys(generated)
    .filter((path) => Object.hasOwn(record.artifacts, path))
    .sort();
  console.log(renderHarnessInfo({ config, cli, paths }));
  return 0;
}
