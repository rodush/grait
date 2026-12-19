import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withoutCredentials } from "./setup-process.mjs";
import { bundledRuntime, runtimeDirectory } from "./runtime-resources.mjs";
import {
  CLI_COMMANDS,
  GITHUB_COMMANDS,
  INSTALLATION_FILE,
  INSTALLER_WORKFLOW_PATH,
  MIN_CLI_VERSION_FIELD,
  NO_CREDENTIAL_HELPERS,
  ORCHESTRATOR_COMMANDS,
  PACKAGE_NAME,
  SOURCE_DEFAULT_BRANCH,
  SOURCE_REPOSITORY,
  TDD_STAGES,
  TOKEN_CREDENTIAL_HELPER,
  WORKFLOW_CONFIG_FILE,
} from "./constants.mjs";
import { gitPackageSpec, repositoryCloneUrl } from "./naming.mjs";

/**
 * Qualifies `grait orchestrator` tasks as freshness command names, such as `orchestrator claim`.
 * @param {string[]} tasks - Orchestrator tasks.
 * @returns {string[]} Qualified command names.
 */
const orchestratorCommands = (tasks) => tasks.map((task) => `${CLI_COMMANDS.ORCHESTRATOR} ${task}`);

/**
 * Qualifies `grait github` tasks as freshness command names, such as `github push`.
 * @param {string[]} tasks - GitHub tasks.
 * @returns {string[]} Qualified command names.
 */
const githubCommands = (tasks) => tasks.map((task) => `${CLI_COMMANDS.GITHUB} ${task}`);

export const STATE_CHANGING_COMMANDS = new Set([
  ...orchestratorCommands([
    ORCHESTRATOR_COMMANDS.READY,
    ORCHESTRATOR_COMMANDS.RESCOPE,
    ORCHESTRATOR_COMMANDS.CLAIM,
    ORCHESTRATOR_COMMANDS.WORKTREE,
    ORCHESTRATOR_COMMANDS.WORKER,
    ORCHESTRATOR_COMMANDS.VERIFY,
    ORCHESTRATOR_COMMANDS.HANDOFF,
    ORCHESTRATOR_COMMANDS.NEXT,
    ORCHESTRATOR_COMMANDS.RESUME_REVIEW,
    ORCHESTRATOR_COMMANDS.REVIEW,
    ORCHESTRATOR_COMMANDS.READY_PR,
    ORCHESTRATOR_COMMANDS.REPLY,
    ORCHESTRATOR_COMMANDS.SYNC,
  ]),
  ...githubCommands([GITHUB_COMMANDS.PUSH, GITHUB_COMMANDS.PR, GITHUB_COMMANDS.REPLY]),
]);
export const READ_ONLY_COMMANDS = new Set([
  ...orchestratorCommands([ORCHESTRATOR_COMMANDS.STATUS]),
  ...githubCommands([GITHUB_COMMANDS.CHECKS]),
]);

const UNSHALLOW = "--unshallow";
/** Tarball written by the printed registry-free installation commands, relative to the checkout. */
const LOCAL_TARBALL = "dist/grait.tgz";
const DIRTY_CHECKOUT_MESSAGE =
  "The checkout has uncommitted or untracked changes; commit, stash, or remove them first";
const STRICT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const OLDER_VERSION = "The running CLI is older";
const UNIDENTIFIED_REVISION = "The running CLI has no source revision";
const UNRELEASED_REVISION = `The running CLI revision is not in the history of ${SOURCE_DEFAULT_BRANCH}`;

const SOURCE_ORIGIN = new RegExp(
  `^(?:https://github\\.com/|(?:ssh://)?git@github\\.com[:/])${SOURCE_REPOSITORY}(?:\\.git)?/?$`,
  "i",
);
const FULL_SHA = /^[a-f0-9]{40}$/;
const REVISION_DIFFERS = "The running CLI revision differs from the required revision";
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
 * Compares two versions by their numeric major, minor, and patch components.
 * @param {*} left - First version string.
 * @param {*} right - Second version string.
 * @returns {number|null} Positive when left is higher, negative when lower, zero when the
 *   components are equal, or null when either is unparseable.
 */
export function compareVersions(left, right) {
  const [have, need] = [left, right].map(parseVersion);
  if (!have || !need) return null;
  const index = have.findIndex((part, position) => part !== need[position]);
  return index < 0 ? 0 : Math.sign(have[index] - need[index]);
}

/**
 * Validates a declared minimum compatible CLI version. Only a plain `X.Y.Z` string is accepted.
 * @param {*} minimum - Declared value of the minimum field.
 * @param {string} ceiling - Package version that the minimum must not exceed.
 * @returns {string|null} What is wrong with the minimum, or null when it is valid.
 */
export function minimumCliVersionProblem(minimum, ceiling) {
  if (minimum === undefined) return `${MIN_CLI_VERSION_FIELD} is missing`;
  if (typeof minimum !== "string" || !STRICT_VERSION.test(minimum))
    return `${MIN_CLI_VERSION_FIELD} must be a version of the form X.Y.Z, found ${JSON.stringify(minimum)}`;
  const order = compareVersions(minimum, ceiling);
  if (order === null)
    return `${MIN_CLI_VERSION_FIELD} ${minimum} cannot be compared with the package version ${JSON.stringify(ceiling)}`;
  return order > 0
    ? `${MIN_CLI_VERSION_FIELD} ${minimum} is above the package version ${ceiling}`
    : null;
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
 * @param {{running: {version?: string, revision?: string}, required: {version?: string, revision?: string}, containsRequired?: boolean}} options - Running and required identities, and whether the running revision is known to contain the required one.
 * @returns {{fresh: boolean, reason: string}} Freshness decision with its reason.
 */
export function assessCliFreshness({ running, required, containsRequired = false }) {
  if (!parseVersion(running?.version))
    return { fresh: false, reason: "The running CLI version is unknown" };
  if (!parseVersion(required?.version))
    return { fresh: false, reason: "The required CLI version is unknown" };
  const order = compareVersions(running.version, required.version);
  if (order > 0) return { fresh: true, reason: "The running CLI is newer" };
  if (order < 0) return { fresh: false, reason: OLDER_VERSION };
  if (
    required.revision &&
    running.revision &&
    running.revision !== required.revision &&
    !containsRequired
  )
    return { fresh: false, reason: REVISION_DIFFERS };
  return { fresh: true, reason: "The running CLI is current" };
}

/**
 * Applies the freshness policy to one command.
 * @param {object} options - Command and CLI identities.
 * @param {string} options.command - Command such as `orchestrator claim`.
 * @param {{version?: string, revision?: string}} options.running - Running CLI.
 * @param {{version?: string, revision?: string}} options.required - Required CLI.
 * @param {string} options.instead - Replacement command text for the diagnostic.
 * @param {boolean} [options.containsRequired] - Whether the running revision contains the required one.
 * @returns {{warning?: string}} A warning for stale read-only commands.
 */
export function enforceCliFreshness({ command, running, required, instead, containsRequired }) {
  const { fresh, reason } = assessCliFreshness({ running, required, containsRequired });
  return fresh ? {} : rejectStaleCli({ command, reason, running, required, instead });
}

/**
 * Refuses a state-changing command or builds the warning for a read-only one.
 * @param {object} options - Command, reason, CLI identities, and remedy text.
 * @returns {{warning: string}} The warning for a read-only command.
 */
function rejectStaleCli({ command, reason, running, required, instead }) {
  const message = `${reason}: running ${describeCli(running)}, required ${describeCli(required)}. Run ${instead}`;
  return rejectCommand(command, {
    refusal: `with an outdated CLI. ${message}`,
    warning: `is using an outdated CLI. ${message}`,
  });
}

/**
 * Throws for a state-changing command and returns the warning for a read-only one.
 * @param {string} command - Command such as `orchestrator claim`.
 * @param {{refusal: string, warning: string}} messages - Message text following the command name.
 * @returns {{warning: string}} The warning for a read-only command.
 */
function rejectCommand(command, { refusal, warning }) {
  if (STATE_CHANGING_COMMANDS.has(command)) throw new Error(`Refusing grait ${command} ${refusal}`);
  if (READ_ONLY_COMMANDS.has(command)) return { warning: `Warning: grait ${command} ${warning}` };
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
 * Fetches from a GitHub repository by its URL. Ambient credential helpers are always disabled;
 * a token, when given, is exposed only to the fetch through the GitHub CLI helper.
 * @param {object} options - Checkout, Git runner, repository, refspec, extra fetch options, and optional token.
 * @returns {Promise<void>} Throws with context when the fetch fails.
 */
async function fetchRepository({ root, git, repo, refspec, fetchOptions = [], token }) {
  const env = {
    ...withoutCredentials(),
    GIT_TERMINAL_PROMPT: "0",
    ...(token && { GH_TOKEN: token }),
  };
  const args = [
    ...NO_CREDENTIAL_HELPERS,
    ...(token ? TOKEN_CREDENTIAL_HELPER : []),
    "fetch",
    "--no-tags",
    ...fetchOptions,
    repositoryCloneUrl(repo),
    refspec,
  ];
  try {
    await git("git", args, { cwd: root, env });
  } catch (error) {
    throw new Error(`Cannot fetch branch ${refspec} of ${repo}: ${error.message}`);
  }
}

/**
 * Looks up a branch in the central repository; nothing is remembered between calls.
 * @param {object} options - Checkout, Git runner, repository, branch name, and optional token.
 * @returns {Promise<boolean>} Whether the central repository has a branch of this name.
 */
export async function hasPublishedBranch({ root, git, repo, branch, token }) {
  const env = {
    ...withoutCredentials(),
    GIT_TERMINAL_PROMPT: "0",
    ...(token && { GH_TOKEN: token }),
  };
  const listing = await git(
    "git",
    [
      ...NO_CREDENTIAL_HELPERS,
      ...(token ? TOKEN_CREDENTIAL_HELPER : []),
      "ls-remote",
      "--heads",
      repositoryCloneUrl(repo),
      `refs/heads/${branch}`,
    ],
    { cwd: root, env },
  );
  return Boolean(listing.stdout.trim());
}

/**
 * Fetches the remote default-branch tip.
 * @param {object} options - Checkout, Git runner, repository, branch, and optional token.
 * @returns {Promise<string>} Full SHA of the remote tip.
 */
export async function fetchRemoteTip({ root, git, repo, defaultBranch, token }) {
  await fetchRepository({ root, git, repo, refspec: defaultBranch, token });
  const sha = (await runGit(root, git)(["rev-parse", "FETCH_HEAD"])).stdout.trim();
  if (!FULL_SHA.test(sha)) throw new Error(`Cannot resolve the remote ${defaultBranch} of ${repo}`);
  return sha;
}

/**
 * Reads the trusted CLI identity from the remote default branch of a public repository.
 * @param {object} options - Checkout, repository, and Git runner.
 * @returns {Promise<{version: string, revision: string, minimum?: *}>} Package version, tip SHA,
 *   and the unvalidated minimum compatible CLI version when the manifest declares one.
 */
export async function trustedDefaultBranchCli({ root, repo, defaultBranch, git }) {
  const revision = await fetchRemoteTip({ root, git, repo, defaultBranch });
  const manifest = JSON.parse(
    (await runGit(root, git)(["show", `${revision}:package.json`])).stdout,
  );
  const minimum = manifest[MIN_CLI_VERSION_FIELD];
  return { version: manifest.version, revision, ...(minimum !== undefined && { minimum }) };
}

/**
 * Builds the commands that bring the local default branch up to date.
 * @param {object} options - Repository, branch, checked-out branch, and relation to the remote.
 * @returns {string} Remedy text.
 */
function defaultBranchRemedy({ repo, defaultBranch, checkedOut, behind }) {
  const fetch = `git fetch ${repositoryCloneUrl(repo)} ${defaultBranch}`;
  const onDefault = checkedOut === defaultBranch;
  if (behind)
    return onDefault
      ? `${fetch} && git merge --ff-only FETCH_HEAD`
      : `${fetch}:${defaultBranch} (or git switch ${defaultBranch} && ${fetch} && git merge --ff-only FETCH_HEAD)`;
  return `${onDefault ? "" : `git switch ${defaultBranch} && `}${fetch} and reconcile the local ${defaultBranch} (git merge or git rebase)`;
}

/**
 * Requires the local default branch to equal the remote default branch.
 * @param {object} options - Checkout, repository, Git runner, and optional fetch token.
 * @returns {Promise<void>} Throws when the local branch is missing, behind, or diverged.
 */
export async function assertDefaultBranchCurrent({ root, repo, defaultBranch, git, token }) {
  const remote = await fetchRemoteTip({ root, git, repo, defaultBranch, token });
  const run = runGit(root, git);
  const resolved = await run(["rev-parse", `refs/heads/${defaultBranch}`], true);
  const local = resolved.stdout.trim();
  if (resolved.code !== 0 || !FULL_SHA.test(local))
    throw new Error(
      `Local ${defaultBranch} is missing; remote ${defaultBranch} of ${repo} is ${remote}. Create it first: git fetch ${repositoryCloneUrl(repo)} ${defaultBranch}:${defaultBranch}`,
    );
  if (local === remote) return;
  const behind = (await run(["merge-base", "--is-ancestor", local, remote], true)).code === 0;
  const current = await run(["branch", "--show-current"], true);
  const remedy = defaultBranchRemedy({
    repo,
    defaultBranch,
    behind,
    checkedOut: current.code === 0 ? current.stdout.trim() : undefined,
  });
  throw new Error(
    `Local ${defaultBranch} ${local} ${behind ? "is behind" : "has diverged from"} remote ${defaultBranch} ${remote}. Update it first: ${remedy}`,
  );
}

/**
 * Explains how to proceed when current-head Green evidence is missing.
 * @param {object} options - Checkout, runner, PR number, recorded handoff head and phase, PR head, and the local HEAD when known.
 * @returns {Promise<string>} Refusal text with the applicable guidance.
 */
export async function missingGreenMessage({
  root,
  git,
  pr,
  recordedHead,
  phase = TDD_STAGES.REVIEW,
  head,
  localHead = head,
}) {
  const base = "Current-head Green evidence is required";
  if (!FULL_SHA.test(recordedHead || ""))
    return `${base}. No Green handoff is recorded; complete the tester and implementer handoffs`;
  if (phase !== TDD_STAGES.REVIEW)
    return `${base}. The recorded handoff is unfinished (phase ${phase}); complete the tester and implementer handoffs`;
  if (recordedHead === head && localHead !== head)
    return `${base}. Local HEAD ${localHead} has unpublished commits after recorded Green ${recordedHead}, which is still the head of PR #${pr}; complete the tester and implementer handoffs for them`;
  if (recordedHead === head)
    return `${base}. The recorded handoff has no valid Green evidence for ${head}; complete the tester and implementer handoffs`;
  const ancestry = FULL_SHA.test(head || "")
    ? await runGit(root, git)(["merge-base", "--is-ancestor", recordedHead, head], true)
    : { code: 1 };
  return ancestry.code === 0
    ? `${base}. The PR head ${head} advanced past recorded Green ${recordedHead}; run grait orchestrator resume-review --pr ${pr} to refresh it`
    : `${base}. Recorded Green ${recordedHead} is not an ancestor of ${head}; reconcile the branch with the tester and implementer`;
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
 * Detects whether the checkout at a directory has the GRAIT source repository as its origin.
 * @param {string} directory - Checkout directory.
 * @param {function} git - Git runner.
 * @returns {Promise<boolean>} True when origin points at the source repository.
 */
async function hasSourceOrigin(directory, git) {
  const origin = await git("git", ["remote", "get-url", "origin"], {
    cwd: directory,
    allowFailure: true,
  });
  return origin.code === 0 && SOURCE_ORIGIN.test(origin.stdout.trim());
}

/**
 * Reads the controller repository declared by a target checkout. An absent or unreadable
 * configuration is left for the command itself to diagnose after the gate.
 * @param {string} root - Target checkout.
 * @returns {Promise<string|undefined>} Lower-case repository name, when declared.
 */
async function controllerRepository(root) {
  try {
    const { controllerRepository: repo } = JSON.parse(
      await readFile(join(root, WORKFLOW_CONFIG_FILE), "utf8"),
    );
    return typeof repo === "string" ? repo.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Locates the checkout used to verify an unpinned CLI against the source default branch.
 * Source runs verify their own checkout; a packaged runtime verifies through a GRAIT source target.
 * @param {string} root - Target checkout.
 * @param {function} git - Git runner.
 * @returns {Promise<string|null>} Checkout for Git reads, or null when the gate does not apply.
 */
async function sourceCheckout(root, git) {
  const controller = await controllerRepository(root);
  if (!bundledRuntime)
    return (!controller || controller === SOURCE_REPOSITORY) &&
      (await hasSourceOrigin(runtimeDirectory, git))
      ? runtimeDirectory
      : null;
  return controller === SOURCE_REPOSITORY && (await hasSourceOrigin(root, git)) ? root : null;
}

/**
 * Builds the replacement command for an installation pin, using its recorded transport.
 * @param {string} root - Target checkout.
 * @param {{version?: string, revision?: string}} pin - Installation pin.
 * @returns {Promise<string>} Remedy text.
 */
async function pinnedRemedy(root, pin) {
  let workflow = "";
  try {
    workflow = await readFile(join(root, INSTALLER_WORKFLOW_PATH), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const historical = `${gitPackageSpec(SOURCE_REPOSITORY)}#${pin.revision}`;
  const transport =
    pin.revision && workflow.includes(historical)
      ? `--allow-git=all --ignore-scripts --package=${historical}`
      : `--ignore-scripts --package=${PACKAGE_NAME}@${pin.version}`;
  return `npm exec --yes ${transport} -- grait install-global to install the pinned CLI`;
}

/**
 * Builds the replacement command for the GRAIT source repository.
 * @param {string} commandName - Command such as `github push`.
 * @returns {string} Remedy text.
 */
function sourceRemedy(commandName) {
  const [cli, task] = commandName.split(" ");
  return `node <up-to-date-checkout>/scripts/${cli}.mjs ${task} ... from the issue worktree (or the checkout the command targets), where <up-to-date-checkout> is a separate checkout that contains the remote ${SOURCE_DEFAULT_BRANCH} tip (update it with git pull --ff-only origin ${SOURCE_DEFAULT_BRANCH}). Leave the HEAD of a claimed story branch unchanged`;
}

/**
 * Checks whether one revision contains another. A shallow checkout may lack the history that
 * links them, so it is deepened from the source repository before the check is repeated.
 * @param {string} directory - Checkout for Git reads.
 * @param {function} git - Git runner.
 * @param {string} ancestor - Revision that must be contained.
 * @param {string} descendant - Revision that must contain it.
 * @returns {Promise<boolean>} True only when ancestry is proven.
 */
async function containsRevision(directory, git, ancestor, descendant) {
  const run = runGit(directory, git);
  const isAncestor = async () =>
    (await run(["merge-base", "--is-ancestor", ancestor, descendant], true)).code === 0;
  if (await isAncestor()) return true;
  const shallow = await run(["rev-parse", "--is-shallow-repository"], true);
  if (shallow.code !== 0 || shallow.stdout.trim() !== "true") return false;
  await fetchRepository({
    root: directory,
    git,
    repo: SOURCE_REPOSITORY,
    refspec: SOURCE_DEFAULT_BRANCH,
    fetchOptions: [UNSHALLOW],
  });
  return isAncestor();
}

/**
 * Explains why a packaged CLI is stale against the source default branch. From the minimum
 * compatible version up to the version on the default branch, the CLI is current when that
 * branch contains its source revision. A newer version is current.
 * @param {string} checkout - GRAIT source checkout for Git reads.
 * @param {function} git - Git runner.
 * @param {{version?: string, revision?: string}} running - Running CLI.
 * @param {{version: string, revision: string, minimum: string}} required - Default-branch identity with a valid minimum.
 * @returns {Promise<string|null>} The reason, or null when the CLI is current.
 */
async function packagedStaleness(checkout, git, running, required) {
  const againstMinimum = assessCliFreshness({
    running: { version: running.version },
    required: { version: required.minimum },
  });
  if (!againstMinimum.fresh) return againstMinimum.reason;
  if (compareVersions(running.version, required.version) > 0) return null;
  if (!FULL_SHA.test(running.revision || "")) return UNIDENTIFIED_REVISION;
  return (await containsRevision(checkout, git, running.revision, required.revision))
    ? null
    : UNRELEASED_REVISION;
}

/**
 * Builds the registry-free commands that build and install a revision from a checkout. Each line
 * ends with `&&`, so a failed step, including the clean-tree guard, never reaches the install.
 * @param {string} revision - Revision argument for the package build.
 * @returns {string} Indented command lines.
 */
export function buildInstallCommands(revision) {
  const install = "npm install --global --ignore-scripts";
  return [
    `[ -z "$(git status --porcelain)" ] || { echo "${DIRTY_CHECKOUT_MESSAGE}" >&2; false; } &&`,
    "npm ci &&",
    "npm run bundle &&",
    `node scripts/pack-package.mjs --revision=${revision} --output=${LOCAL_TARBALL} &&`,
    `${install} ./${LOCAL_TARBALL}`,
  ]
    .map((line) => `  ${line}`)
    .join("\n");
}

/**
 * Builds the update commands for a packaged CLI: the registry release of the minimum, and a
 * build from the default branch for the time that release is not published yet.
 * @param {{revision: string, minimum: string}} required - Default-branch identity with a valid minimum.
 * @returns {string} Remedy text.
 */
function packagedRemedy({ revision, minimum }) {
  return `npm install --global --ignore-scripts ${PACKAGE_NAME}@${minimum}
If npm does not have ${minimum} yet, build and install ${SOURCE_DEFAULT_BRANCH} instead. From a clean checkout of ${SOURCE_REPOSITORY} at the ${SOURCE_DEFAULT_BRANCH} tip ${revision}, run:
${buildInstallCommands(revision)}`;
}

/**
 * Warns that freshness could not be verified for a read-only command, and rethrows otherwise.
 * @param {string} commandName - Command such as `github push`.
 * @param {Error} error - Verification failure.
 * @returns {void}
 */
function warnUnverified(commandName, error) {
  if (!READ_ONLY_COMMANDS.has(commandName)) throw error;
  console.error(`Warning: cannot verify CLI freshness for grait ${commandName}: ${error.message}`);
}

/**
 * Gates a packaged CLI without an installation pin in the GRAIT source repository. An invalid
 * minimum on the default branch fails closed for every running version, including a newer one.
 * @param {string} commandName - Command such as `github push`.
 * @param {string} checkout - GRAIT source checkout for Git reads.
 * @param {function} git - Git runner.
 * @param {{version: string, revision: string, minimum?: *}} required - Default-branch identity.
 * @returns {Promise<void>} Throws for stale state-changing commands; warns for read-only ones.
 */
async function gatePackagedCli(commandName, checkout, git, required) {
  const problem = minimumCliVersionProblem(required.minimum, required.version);
  if (problem) {
    const message = `the minimum compatible CLI version on ${SOURCE_DEFAULT_BRANCH} (${required.revision}) is invalid: ${problem}. Updating the CLI does not help; fix ${MIN_CLI_VERSION_FIELD} in package.json on ${SOURCE_DEFAULT_BRANCH}. To publish that fix, run ${sourceRemedy(commandName)}`;
    const { warning } = rejectCommand(commandName, {
      refusal: `because ${message}`,
      warning: `cannot verify CLI freshness: ${message}`,
    });
    return console.error(warning);
  }
  const running = await runningCli(git);
  let reason;
  try {
    reason = await packagedStaleness(checkout, git, running, required);
  } catch (error) {
    return warnUnverified(commandName, error);
  }
  if (!reason) return;
  const message = `${reason}: running ${describeCli(running)}, required ${required.minimum} or newer from ${SOURCE_DEFAULT_BRANCH} (${describeCli(required)}). Run ${packagedRemedy(required)}`;
  const { warning } = rejectCommand(commandName, {
    refusal: `with an outdated CLI. ${message}`,
    warning: `is using an outdated CLI. ${message}`,
  });
  console.error(warning);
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
  let identity;
  if (pin) identity = { required: pin, instead: await pinnedRemedy(root, pin) };
  else {
    const checkout = await sourceCheckout(root, git);
    if (!checkout) return;
    let required;
    try {
      required = await trustedDefaultBranchCli({
        root: checkout,
        repo: SOURCE_REPOSITORY,
        defaultBranch: SOURCE_DEFAULT_BRANCH,
        git,
      });
    } catch (error) {
      return warnUnverified(commandName, error);
    }
    if (bundledRuntime) return gatePackagedCli(commandName, checkout, git, required);
    identity = { required, checkout, instead: sourceRemedy(commandName) };
  }
  const running = await runningCli(git);
  let containsRequired = false;
  // Only a same-version revision mismatch depends on ancestry; other outcomes need no history.
  if (
    identity.checkout &&
    running.revision &&
    assessCliFreshness({ running, required: identity.required }).reason === REVISION_DIFFERS
  ) {
    try {
      containsRequired = await containsRevision(
        identity.checkout,
        git,
        identity.required.revision,
        running.revision,
      );
    } catch (error) {
      warnUnverified(commandName, error);
    }
  }
  const { warning } = enforceCliFreshness({
    command: commandName,
    running,
    required: identity.required,
    instead: identity.instead,
    containsRequired,
  });
  if (warning) console.error(warning);
}
