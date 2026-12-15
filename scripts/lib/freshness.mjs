import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withoutCredentials } from "./setup-process.mjs";
import { bundledRuntime, runtimeDirectory } from "./runtime-resources.mjs";

export const STATE_CHANGING_COMMANDS = new Set([
  "orchestrator claim",
  "orchestrator next",
  "orchestrator resume-review",
  "orchestrator review",
  "orchestrator ready-pr",
  "orchestrator sync",
  "github push",
  "github pr",
]);
export const READ_ONLY_COMMANDS = new Set(["orchestrator status", "github checks"]);
export const INSTALLATION_FILE = ".grait/installation.json";
export const SOURCE_REPOSITORY = "rodush/grait";
export const SOURCE_DEFAULT_BRANCH = "main";

const SOURCE_ORIGIN = new RegExp(
  `^(?:https://github\\.com/|(?:ssh://)?git@github\\.com[:/])${SOURCE_REPOSITORY}(?:\\.git)?/?$`,
  "i",
);
const FULL_SHA = /^[a-f0-9]{40}$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

/**
 * Parses a semantic version into numeric components.
 * @param {*} version - Candidate version string.
 * @returns {number[]|null} Major, minor, and patch numbers, or null when unparseable.
 */
function parseVersion(version) {
  const match = typeof version === "string" ? VERSION.exec(version) : null;
  return match ? match.slice(1).map(Number) : null;
}

/**
 * Formats a version and optional revision for diagnostics.
 * @param {{version?: string, revision?: string}} cli - CLI identity.
 * @returns {string} Human-readable identity.
 */
function describeCli({ version, revision }) {
  return `${version || "unknown version"}${revision ? ` (${revision})` : ""}`;
}

/**
 * Decides whether the running CLI satisfies the required CLI.
 * @param {{running: {version?: string, revision?: string}, required: {version?: string, revision?: string}}} options - Running and required identities.
 * @returns {{fresh: boolean, reason: string}} Freshness decision with its reason.
 */
export function assessCliFreshness({ running, required }) {
  const have = parseVersion(running?.version);
  const need = parseVersion(required?.version);
  if (!have) return { fresh: false, reason: "The running CLI version is unknown" };
  if (!need) return { fresh: false, reason: "The required CLI version is unknown" };
  for (let index = 0; index < have.length; index++) {
    if (have[index] > need[index]) return { fresh: true, reason: "The running CLI is newer" };
    if (have[index] < need[index]) return { fresh: false, reason: "The running CLI is older" };
  }
  if (required.revision && running.revision && running.revision !== required.revision)
    return { fresh: false, reason: "The running CLI revision differs from the required revision" };
  return { fresh: true, reason: "The running CLI is current" };
}

/**
 * Applies the freshness policy to one command.
 * @param {object} options - Command and CLI identities.
 * @param {string} options.command - Command such as `orchestrator claim`.
 * @param {{version?: string, revision?: string}} options.running - Running CLI.
 * @param {{version?: string, revision?: string}} options.required - Required CLI.
 * @param {string} options.instead - Replacement command text for the diagnostic.
 * @returns {{warning?: string}} A warning for stale read-only commands.
 */
export function enforceCliFreshness({ command, running, required, instead }) {
  const { fresh, reason } = assessCliFreshness({ running, required });
  if (fresh) return {};
  const message = `${reason}: running ${describeCli(running)}, required ${describeCli(required)}. Run ${instead}`;
  if (STATE_CHANGING_COMMANDS.has(command))
    throw new Error(`Refusing grait ${command} with an outdated CLI. ${message}`);
  if (READ_ONLY_COMMANDS.has(command))
    return { warning: `Warning: grait ${command} is using an outdated CLI. ${message}` };
  throw new Error(`Unknown command for CLI freshness: ${command}`);
}

/**
 * Reads the installation pin recorded by the installer.
 * @param {string} root - Project root.
 * @returns {Promise<{version: string, revision?: string}|null>} The pin, or null when absent.
 */
export async function readInstallationPin(root) {
  let text;
  try {
    text = await readFile(join(root, INSTALLATION_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw new Error(`Cannot read the installation record ${INSTALLATION_FILE}: invalid JSON`);
  }
  if (!record || typeof record !== "object")
    throw new Error(`Cannot read the installation record ${INSTALLATION_FILE}: invalid content`);
  return { version: record.version, revision: record.revision };
}

/**
 * Builds a Git runner for credential-free reads in the checkout.
 * @param {string} root - Checkout directory.
 * @param {function} git - Injected Git runner.
 * @returns {function(string[], boolean=): Promise<object>} Runner for Git arguments.
 */
function runGit(root, git) {
  const env = { ...withoutCredentials(), GIT_TERMINAL_PROMPT: "0" };
  return (args, allowFailure = false) => git("git", args, { cwd: root, env, allowFailure });
}

/**
 * Fetches the remote default-branch tip without credentials.
 * @param {function(string[], boolean=): Promise<object>} run - Git runner.
 * @param {string} repo - Repository full name.
 * @param {string} defaultBranch - Default branch name.
 * @returns {Promise<string>} Full SHA of the remote tip.
 */
async function fetchRemoteTip(run, repo, defaultBranch) {
  await run(["fetch", "--no-tags", `https://github.com/${repo}.git`, defaultBranch]);
  const sha = (await run(["rev-parse", "FETCH_HEAD"])).stdout.trim();
  if (!FULL_SHA.test(sha)) throw new Error(`Cannot resolve the remote ${defaultBranch} tip`);
  return sha;
}

/**
 * Reads the trusted CLI identity from the remote default branch.
 * @param {object} options - Checkout, repository, and Git runner.
 * @returns {Promise<{version: string, revision: string}>} Package version and tip SHA.
 */
export async function trustedDefaultBranchCli({ root, repo, defaultBranch, git }) {
  const run = runGit(root, git);
  const revision = await fetchRemoteTip(run, repo, defaultBranch);
  const manifest = JSON.parse((await run(["show", `${revision}:package.json`])).stdout);
  return { version: manifest.version, revision };
}

/**
 * Requires the local default branch to equal the remote default branch.
 * @param {object} options - Checkout, repository, and Git runner.
 * @returns {Promise<void>} Throws when the local branch is behind or diverged.
 */
export async function assertDefaultBranchCurrent({ root, repo, defaultBranch, git }) {
  const run = runGit(root, git);
  const remote = await fetchRemoteTip(run, repo, defaultBranch);
  const local = (await run(["rev-parse", `refs/heads/${defaultBranch}`])).stdout.trim();
  if (local === remote) return;
  const behind = (await run(["merge-base", "--is-ancestor", local, remote], true)).code === 0;
  const update = behind
    ? `git fetch https://github.com/${repo}.git ${defaultBranch} && git merge --ff-only FETCH_HEAD`
    : `git fetch https://github.com/${repo}.git ${defaultBranch} and reconcile the local ${defaultBranch} (git merge or git pull --rebase)`;
  throw new Error(
    `Local ${defaultBranch} ${local} ${behind ? "is behind" : "has diverged from"} remote ${defaultBranch} ${remote}. Update it first: ${update}`,
  );
}

/**
 * Explains how to proceed when current-head Green evidence is missing.
 * @param {object} options - Checkout, runner, PR number, recorded Green head, and current head.
 * @returns {Promise<string>} Guidance appended to the refusal.
 */
export async function missingGreenMessage({ root, git, pr, recordedHead, head }) {
  const base = "Current-head Green evidence is required";
  let ancestor = false;
  if (FULL_SHA.test(recordedHead || "") && FULL_SHA.test(head || ""))
    ancestor =
      (await runGit(root, git)(["merge-base", "--is-ancestor", recordedHead, head], true)).code ===
      0;
  return ancestor
    ? `${base}. The PR head ${head} advanced past recorded Green ${recordedHead}; run grait orchestrator resume-review --pr ${pr} to refresh it`
    : `${base}. Recorded Green ${recordedHead || "is missing"} is not an ancestor of ${head}; reconcile the branch with the tester and implementer`;
}

/**
 * Identifies the running CLI from its package manifest or checkout.
 * @param {function} git - Git runner.
 * @returns {Promise<{version: string, revision?: string}>} Running CLI identity.
 */
export async function runningCli(git) {
  const manifest = JSON.parse(
    await readFile(
      join(runtimeDirectory, bundledRuntime ? "../package.json" : "package.json"),
      "utf8",
    ),
  );
  if (bundledRuntime) return { version: manifest.version, revision: manifest.graitSourceRevision };
  const head = await git("git", ["rev-parse", "HEAD"], {
    cwd: runtimeDirectory,
    allowFailure: true,
  });
  return { version: manifest.version, revision: head.code === 0 ? head.stdout.trim() : undefined };
}

/**
 * Detects whether the running scripts belong to a checkout of the GRAIT source repository.
 * @param {function} git - Git runner.
 * @returns {Promise<boolean>} True when origin points at the source repository.
 */
async function isSourceCheckout(git) {
  const origin = await git("git", ["remote", "get-url", "origin"], {
    cwd: runtimeDirectory,
    allowFailure: true,
  });
  return origin.code === 0 && SOURCE_ORIGIN.test(origin.stdout.trim());
}

/**
 * Gates a CLI command on the freshness of the running CLI.
 * @param {string} commandName - Command such as `github push`.
 * @param {object} options - Project root, Git runner, and optional overrides.
 * @returns {Promise<void>} Throws for stale state-changing commands; warns for read-only ones.
 */
export async function gateCliFreshness(commandName, { root = process.cwd(), git }) {
  if (!STATE_CHANGING_COMMANDS.has(commandName) && !READ_ONLY_COMMANDS.has(commandName)) return;
  const pin = await readInstallationPin(root);
  // Without a pin, only a source checkout has a trusted requirement: its remote default branch.
  if (!pin && (bundledRuntime || !(await isSourceCheckout(git)))) return;
  let required = pin;
  if (!pin) {
    try {
      required = await trustedDefaultBranchCli({
        root: runtimeDirectory,
        repo: SOURCE_REPOSITORY,
        defaultBranch: SOURCE_DEFAULT_BRANCH,
        git,
      });
    } catch (error) {
      if (!READ_ONLY_COMMANDS.has(commandName)) throw error;
      console.error(
        `Warning: cannot verify CLI freshness for grait ${commandName}: ${error.message}`,
      );
      return;
    }
  }
  const instead = pin
    ? `grait install-global --revision ${pin.revision || "<pinned revision>"} to install the pinned CLI`
    : `git pull --ff-only origin ${SOURCE_DEFAULT_BRANCH} in the coordinator checkout`;
  const { warning } = enforceCliFreshness({
    command: commandName,
    running: await runningCli(git),
    required,
    instead,
  });
  if (warning) console.error(warning);
}
