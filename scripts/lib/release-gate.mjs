/**
 * Release gate for the GRAIT source repository. Installed CLIs are identified by their version
 * in the freshness gate, so shipped behavior may only change with a new version, and the
 * declared minimum compatible CLI version must be one that `main` can satisfy.
 */
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { command, withoutCredentials } from "./setup-process.mjs";
import { generateHarnessFiles } from "./harnesses.mjs";
import { repositoryCloneUrl } from "./naming.mjs";
import { compareVersions, minimumCliVersionProblem } from "./freshness.mjs";
import { CHANGELOG_FILE, changelogFailures } from "./changelog.mjs";
import {
  GITHUB_URL,
  MIN_CLI_VERSION_FIELD,
  NO_CREDENTIAL_HELPERS,
  PACKAGE_ENTRY,
  PACKAGE_NAME,
  REPOSITORY_FILES,
  SOURCE_DEFAULT_BRANCH,
  SOURCE_REPOSITORY,
  WORKFLOW_CONFIG_FILE,
} from "./constants.mjs";

const MANIFEST_FILE = "package.json";
const LOCKFILE = "package-lock.json";
const MODULES_DIRECTORY = "node_modules";
const BUNDLE_SCRIPT = "scripts/bundle.mjs";
/** Locked packages that compile into, or are embedded in, the bundle. */
const BUNDLED_DEPENDENCIES = ["esbuild", "smol-toml", "yaml"];
/** Directory whose files ship as agent skills. */
const SKILLS_DIRECTORY = "automation/skills";
/** Checkout entries that are not inputs of a bundle build. */
const NON_SOURCE_ENTRIES = new Set([".git", MODULES_DIRECTORY, "dist"]);
const TEMPORARY_PREFIX = "grait-release-gate-";
const GITHUB_REMOTE = /github\.com[:/]+([^/]+\/[^/]+?)(?:\.git)?\/?$/i;
const FETCHED_REF = "FETCH_HEAD";

/**
 * Runs credential-free Git.
 * @param {string[]} args - Git arguments.
 * @param {object} options - Working directory and whether a nonzero exit is returned.
 * @returns {Promise<{stdout: string, code: number|null}>} Command result.
 */
function git(args, { cwd, allowFailure = false }) {
  return command("git", [...NO_CREDENTIAL_HELPERS, ...args], {
    cwd,
    allowFailure,
    env: { ...withoutCredentials(), GIT_TERMINAL_PROMPT: "0" },
  });
}

/**
 * Reads and parses a JSON file of a checkout.
 * @param {string} root - Checkout directory.
 * @param {string} path - Repository-relative file.
 * @returns {Promise<*>} Parsed content.
 */
const readJson = async (root, path) => JSON.parse(await readFile(join(root, path), "utf8"));

/**
 * Lists repository-relative files beneath a directory of a checkout.
 * @param {string} root - Checkout directory.
 * @param {string} directory - Repository-relative directory.
 * @returns {Promise<string[]>} File paths; empty when the directory is absent.
 */
async function listFiles(root, directory) {
  let entries;
  try {
    entries = await readdir(join(root, directory), { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

/**
 * Reads a file that may be absent.
 * @param {string} root - Checkout directory.
 * @param {string} path - Repository-relative file.
 * @returns {Promise<string|null>} File text, or null when absent.
 */
const readOptional = (root, path) =>
  readFile(join(root, path), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

/**
 * Initializes a disposable repository holding the history of the source default branch,
 * fetched from the source repository or, failing that, the checkout's origin.
 * @param {string} repository - Empty directory for the repository.
 * @param {string|null} origin - Origin URL of the candidate checkout.
 * @param {string} root - Candidate checkout, used to resolve a relative origin.
 * @returns {Promise<void>} Throws when no remote provides the branch.
 */
async function fetchDefaultBranch(repository, origin, root) {
  await git(["init", "--quiet", repository], { cwd: root });
  const failures = [];
  for (const url of [repositoryCloneUrl(SOURCE_REPOSITORY), origin].filter(Boolean)) {
    const result = await git(
      [
        `--git-dir=${join(repository, ".git")}`,
        "fetch",
        "--no-tags",
        "--quiet",
        url,
        SOURCE_DEFAULT_BRANCH,
      ],
      { cwd: root, allowFailure: true },
    );
    if (result.code !== 0) {
      failures.push(result.stderr.trim());
      continue;
    }
    const shallow = await git(["rev-parse", "--is-shallow-repository"], { cwd: repository });
    if (shallow.stdout.trim() !== "true") return;
    failures.push(`The history fetched from a configured remote is shallow`);
  }
  throw new Error(
    `Cannot read the history of ${SOURCE_DEFAULT_BRANCH} to check the package version against its release:\n${failures.join("\n")}`,
  );
}

/**
 * Reads the origin URL of a checkout.
 * @param {string} root - Checkout directory.
 * @returns {Promise<string|null>} Origin URL, or null when there is no origin.
 */
async function originUrl(root) {
  const remote = await git(["remote", "get-url", "origin"], { cwd: root, allowFailure: true });
  return remote.code === 0 ? remote.stdout.trim() : null;
}

/**
 * Reads the package version on the source default branch, from the same remotes as the gate.
 * @param {string} root - Candidate checkout.
 * @returns {Promise<string>} Package version on the default branch.
 */
export async function defaultBranchVersion(root) {
  const repository = await mkdtemp(join(tmpdir(), TEMPORARY_PREFIX));
  try {
    await fetchDefaultBranch(repository, await originUrl(root), root);
    const tip = await git(["show", `${FETCHED_REF}:${MANIFEST_FILE}`], { cwd: repository });
    return JSON.parse(tip.stdout).version;
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
}

/**
 * Finds the commit in which the default branch first had a package version.
 * @param {string} repository - Repository with the fetched default branch.
 * @param {string} version - Package version to find.
 * @returns {Promise<string|null>} Commit SHA, or null when the branch never had the version.
 */
async function findReleaseCommit(repository, version) {
  const history = await git(
    ["rev-list", "--first-parent", "--reverse", FETCHED_REF, "--", MANIFEST_FILE],
    { cwd: repository },
  );
  for (const commit of history.stdout.split("\n").filter(Boolean)) {
    const manifest = await git(["show", `${commit}:${MANIFEST_FILE}`], {
      cwd: repository,
      allowFailure: true,
    });
    if (manifest.code === 0 && JSON.parse(manifest.stdout).version === version) return commit;
  }
  return null;
}

/**
 * Builds the CLI bundle of a prepared source directory.
 * @param {string} directory - Source directory without dependencies.
 * @param {string} modules - Real path of the dependency directory to build with.
 * @returns {Promise<Buffer>} Bundle contents.
 */
async function buildBundle(directory, modules) {
  await symlink(modules, join(directory, MODULES_DIRECTORY), "dir");
  const result = await command(process.execPath, [BUNDLE_SCRIPT], {
    cwd: directory,
    allowFailure: true,
    env: withoutCredentials(),
  });
  if (result.code !== 0)
    throw new Error(
      `Cannot build the CLI bundle for the release check:\n${result.stderr.trim() || result.stdout.trim()}`,
    );
  return readFile(join(directory, PACKAGE_ENTRY));
}

/**
 * Lists shipped artifacts of the candidate that differ from the release.
 * @param {string} root - Candidate checkout.
 * @param {string} release - Checkout of the release commit.
 * @param {string} candidate - Empty directory for a build copy of the candidate.
 * @returns {Promise<string[]>} Differing artifacts.
 */
async function changedArtifacts(root, release, candidate) {
  const changed = new Set();
  const shipped = new Map();
  const instructionFiles = [REPOSITORY_FILES.SHARED_POLICY, REPOSITORY_FILES.AGENT_DEFINITIONS];
  for (const checkout of [root, release])
    instructionFiles.push(...(await listFiles(checkout, SKILLS_DIRECTORY)));
  for (const path of instructionFiles) shipped.set(path, await readOptional(root, path));
  for (const [path, contents] of await generateHarnessFiles(root)) shipped.set(path, contents);
  for (const [path, contents] of shipped)
    if (contents !== (await readOptional(release, path))) changed.add(path);

  const [lock, releaseLock] = await Promise.all(
    [root, release].map((checkout) => readJson(checkout, LOCKFILE)),
  );
  for (const name of BUNDLED_DEPENDENCIES) {
    const key = `${MODULES_DIRECTORY}/${name}`;
    if (lock.packages?.[key]?.version !== releaseLock.packages?.[key]?.version)
      changed.add(`${PACKAGE_ENTRY} (locked ${name} version)`);
  }

  // Both bundles are built in sibling directories against the same dependencies, so paths and
  // a symlinked node_modules cannot make identical sources differ.
  await cp(root, candidate, {
    recursive: true,
    filter: (source) => source === root || !NON_SOURCE_ENTRIES.has(basename(source)),
  });
  const modules = await realpath(join(root, MODULES_DIRECTORY));
  const [built, released] = await Promise.all(
    [candidate, release].map((directory) => buildBundle(directory, modules)),
  );
  if (!built.equals(released)) changed.add(PACKAGE_ENTRY);
  return [...changed].sort();
}

/**
 * Decides whether a checkout belongs to the GRAIT source repository. The repository is
 * identified by Actions or by a GitHub origin, which a candidate cannot edit; values from the
 * candidate tree decide only when neither is available.
 * @param {string} root - Candidate checkout.
 * @param {string|null} origin - Origin URL of the candidate checkout.
 * @returns {Promise<boolean>} True when the release gate applies.
 */
async function isSourceRepository(root, origin) {
  // A repository created from the template keeps the source configuration until its setup runs,
  // so its own identity takes precedence over that configuration.
  const hosted = [GITHUB_URL, "git@", "ssh://git@"].some((prefix) => origin?.startsWith(prefix));
  const repository = process.env.GITHUB_REPOSITORY || (hosted && GITHUB_REMOTE.exec(origin)?.[1]);
  if (repository) return repository.toLowerCase() === SOURCE_REPOSITORY;
  const config = await readJson(root, WORKFLOW_CONFIG_FILE);
  if (config.controllerRepository?.toLowerCase() !== SOURCE_REPOSITORY) return false;
  return (await readJson(root, MANIFEST_FILE)).name === PACKAGE_NAME;
}

/**
 * Rejects a candidate minimum compatible CLI version that is numerically lower than the one on
 * the default branch. A default branch without a minimum has nothing to lower.
 * @param {string} candidate - Valid minimum declared by the candidate.
 * @param {*} current - Minimum declared on the default branch.
 * @returns {string|null} Failure message, or null when the minimum is not lowered.
 */
function minimumLoweredFailure(candidate, current) {
  if (typeof current !== "string" || compareVersions(candidate, current) !== -1) return null;
  return `${MIN_CLI_VERSION_FIELD} ${candidate} is lower than ${current} on ${SOURCE_DEFAULT_BRANCH}. The minimum compatible CLI version must never be lowered; set ${MIN_CLI_VERSION_FIELD} in ${MANIFEST_FILE} to ${current} or higher; see docs/grait-development.md`;
}

/**
 * Checks that a candidate GRAIT source checkout bumps its package version whenever its CLI
 * bundle or shipped agent instructions differ from the release of that version, and that it
 * declares a valid minimum compatible CLI version no higher than its own version. Also checks
 * that the changelog has one entry per version and an entry exactly for a version bump.
 * @param {string} root - Candidate checkout.
 * @returns {Promise<string[]>} Failure messages; empty when the check passes or does not apply.
 */
export async function releaseGateFailures(root) {
  const origin = await originUrl(root);
  if (!(await isSourceRepository(root, origin))) return [];
  const manifest = await readJson(root, MANIFEST_FILE);

  const problem = minimumCliVersionProblem(manifest[MIN_CLI_VERSION_FIELD], manifest.version);
  if (problem)
    return [
      `Invalid minimum compatible CLI version: ${problem}. Set ${MIN_CLI_VERSION_FIELD} in ${MANIFEST_FILE}; see docs/grait-development.md`,
    ];

  const lockedVersion = (await readJson(root, LOCKFILE)).version;
  if (lockedVersion !== manifest.version)
    return [
      `${LOCKFILE} has version ${lockedVersion} and ${MANIFEST_FILE} has ${manifest.version}; bump both together`,
    ];

  const scratch = await realpath(await mkdtemp(join(tmpdir(), TEMPORARY_PREFIX)));
  try {
    const [repository, release, candidate] = ["history", "release", "candidate"].map((name) =>
      join(scratch, name),
    );
    await Promise.all([repository, release].map((directory) => mkdir(directory)));
    await fetchDefaultBranch(repository, origin, root);
    const tip = await git(["show", `${FETCHED_REF}:${MANIFEST_FILE}`], { cwd: repository });
    const current = JSON.parse(tip.stdout).version;
    if (manifest.version !== current && !(compareVersions(manifest.version, current) > 0))
      return [
        `Package version ${manifest.version} is not higher than ${current} on ${SOURCE_DEFAULT_BRANCH}. Bump the package version above ${current} in ${MANIFEST_FILE} and ${LOCKFILE}; see docs/grait-development.md`,
      ];
    const loweredMinimum = minimumLoweredFailure(
      manifest[MIN_CLI_VERSION_FIELD],
      JSON.parse(tip.stdout)[MIN_CLI_VERSION_FIELD],
    );
    if (loweredMinimum) return [loweredMinimum];
    const mainChangelog = await git(["show", `${FETCHED_REF}:${CHANGELOG_FILE}`], {
      cwd: repository,
      allowFailure: true,
    });
    const failures = changelogFailures({
      changelog: (await readOptional(root, CHANGELOG_FILE)) ?? "",
      mainChangelog: mainChangelog.code === 0 ? mainChangelog.stdout : "",
      version: manifest.version,
      bumped: manifest.version !== current,
    });
    const commit = await findReleaseCommit(repository, manifest.version);
    if (!commit) return failures;
    await git([`--work-tree=${release}`, "checkout", "--force", commit, "--", "."], {
      cwd: repository,
    });
    const changed = await changedArtifacts(root, release, candidate);
    return changed.length
      ? [
          ...failures,
          `Shipped GRAIT artifacts differ from release ${manifest.version} (${SOURCE_DEFAULT_BRANCH} commit ${commit}):\n${changed.map((path) => `  - ${path}`).join("\n")}\nBump the package version from ${manifest.version} in ${MANIFEST_FILE} and ${LOCKFILE}; see docs/grait-development.md`,
        ]
      : failures;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
