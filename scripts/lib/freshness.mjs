import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withoutCredentials } from "./setup-process.mjs";
import { bundledRuntime, runtimeDirectory } from "./runtime-resources.mjs";
import {
  CLI_COMMANDS,
  GITHUB_COMMANDS,
  GITHUB_URL,
  INSTALLATION_FILE,
  NO_CREDENTIAL_HELPERS,
  NPM_FLAGS,
  ORCHESTRATOR_COMMANDS,
  PACKAGE_NAME,
  SOURCE_DEFAULT_BRANCH,
  SOURCE_REPOSITORY,
  TDD_STAGES,
  TOKEN_CREDENTIAL_HELPER,
  WORKFLOW_CONFIG_FILE,
} from "./constants.mjs";

export { INSTALLATION_FILE, SOURCE_DEFAULT_BRANCH, SOURCE_REPOSITORY };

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
    ORCHESTRATOR_COMMANDS.SYNC,
  ]),
  ...githubCommands([GITHUB_COMMANDS.PUSH, GITHUB_COMMANDS.PR]),
]);
export const READ_ONLY_COMMANDS = new Set([
  ...orchestratorCommands([ORCHESTRATOR_COMMANDS.STATUS]),
  ...githubCommands([GITHUB_COMMANDS.CHECKS]),
]);

const UNSHALLOW = "--unshallow";

/**
 * Builds the HTTPS clone URL of a GitHub repository.
 * @param {string} repo - Repository full name.
 * @returns {string} Remote URL.
 */
const repositoryUrl = (repo) => `${GITHUB_URL}/${repo}.git`;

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
  const have = parseVersion(running?.version);
  const need = parseVersion(required?.version);
  if (!have) return { fresh: false, reason: "The running CLI version is unknown" };
  if (!need) return { fresh: false, reason: "The required CLI version is unknown" };
  for (let index = 0; index < have.length; index++) {
    if (have[index] > need[index]) return { fresh: true, reason: "The running CLI is newer" };
    if (have[index] < need[index]) return { fresh: false, reason: "The running CLI is older" };
  }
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
    repositoryUrl(repo),
    refspec,
  ];
  try {
    await git("git", args, { cwd: root, env });
  } catch (error) {
    throw new Error(`Cannot fetch branch ${refspec} of ${repo}: ${error.message}`);
  }
}

/**
 * Fetches the remote default-branch tip.
 * @param {object} options - Checkout, Git runner, repository, branch, and optional token.
 * @returns {Promise<string>} Full SHA of the remote tip.
 */
async function fetchRemoteTip({ root, git, repo, defaultBranch, token }) {
  await fetchRepository({ root, git, repo, refspec: defaultBranch, token });
  const sha = (await runGit(root, git)(["rev-parse", "FETCH_HEAD"])).stdout.trim();
  if (!FULL_SHA.test(sha)) throw new Error(`Cannot resolve the remote ${defaultBranch} of ${repo}`);
  return sha;
}

/**
 * Reads the trusted CLI identity from the remote default branch of a public repository.
 * @param {object} options - Checkout, repository, and Git runner.
 * @returns {Promise<{version: string, revision: string}>} Package version and tip SHA.
 */
export async function trustedDefaultBranchCli({ root, repo, defaultBranch, git }) {
  const revision = await fetchRemoteTip({ root, git, repo, defaultBranch });
  const manifest = JSON.parse(
    (await runGit(root, git)(["show", `${revision}:package.json`])).stdout,
  );
  return { version: manifest.version, revision };
}

/**
 * Builds the commands that bring the local default branch up to date.
 * @param {object} options - Repository, branch, checked-out branch, and relation to the remote.
 * @returns {string} Remedy text.
 */
function defaultBranchRemedy({ repo, defaultBranch, checkedOut, behind }) {
  const fetch = `git fetch ${repositoryUrl(repo)} ${defaultBranch}`;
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
      `Local ${defaultBranch} is missing; remote ${defaultBranch} of ${repo} is ${remote}. Create it first: git fetch ${repositoryUrl(repo)} ${defaultBranch}:${defaultBranch}`,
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
    workflow = await readFile(join(root, ".github/workflows/grait.yml"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const historical = `git+${repositoryUrl(SOURCE_REPOSITORY)}#${pin.revision}`;
  const transport =
    pin.revision && workflow.includes(historical)
      ? `--allow-git=all ${NPM_FLAGS.IGNORE_SCRIPTS} --package=${historical}`
      : `${NPM_FLAGS.IGNORE_SCRIPTS} --package=${PACKAGE_NAME}@${pin.version}`;
  return `npm exec --yes ${transport} -- grait install-global to install the pinned CLI`;
}

/**
 * Builds the replacement command for the GRAIT source repository.
 * @param {string} commandName - Command such as `github push`.
 * @returns {string} Remedy text.
 */
function sourceRemedy(commandName) {
  const [cli, task] = commandName.split(" ");
  if (bundledRuntime) return `npm run ${cli} -- from an up-to-date ${SOURCE_REPOSITORY} checkout`;
  return `node <up-to-date-checkout>/scripts/${cli}.mjs ${task} ... from the issue worktree (or the checkout the command targets), where <up-to-date-checkout> is a separate checkout that contains the remote ${SOURCE_DEFAULT_BRANCH} tip (update it with git pull --ff-only origin ${SOURCE_DEFAULT_BRANCH}). Leave the HEAD of a claimed story branch unchanged`;
}

/**
 * Checks whether the running revision contains the required revision. A shallow checkout
 * may lack the history that links them, so it is deepened from the source repository
 * before the check is repeated.
 * @param {string} directory - Checkout holding both commits.
 * @param {function} git - Git runner.
 * @param {{revision?: string}} running - Running CLI.
 * @param {{revision: string}} required - Required CLI.
 * @returns {Promise<boolean>} True only when ancestry is proven.
 */
async function containsRevision(directory, git, running, required) {
  if (!running.revision || running.revision === required.revision) return false;
  const run = runGit(directory, git);
  const isAncestor = async () =>
    (await run(["merge-base", "--is-ancestor", required.revision, running.revision], true)).code ===
    0;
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
      if (!READ_ONLY_COMMANDS.has(commandName)) throw error;
      console.error(
        `Warning: cannot verify CLI freshness for grait ${commandName}: ${error.message}`,
      );
      return;
    }
    identity = { required, checkout, instead: sourceRemedy(commandName) };
  }
  const running = await runningCli(git);
  let containsRequired = false;
  // Only a same-version revision mismatch depends on ancestry; other outcomes need no history.
  if (
    identity.checkout &&
    assessCliFreshness({ running, required: identity.required }).reason === REVISION_DIFFERS
  ) {
    try {
      containsRequired = await containsRevision(identity.checkout, git, running, identity.required);
    } catch (error) {
      if (!READ_ONLY_COMMANDS.has(commandName)) throw error;
      console.error(
        `Warning: cannot verify CLI freshness for grait ${commandName}: ${error.message}`,
      );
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
