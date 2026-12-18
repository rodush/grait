import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SetupState } from "../../scripts/lib/setup-state.mjs";
import { planInstallation } from "../../src/installer.mjs";
import { artifactOwnership } from "../../src/installation-record.mjs";
import {
  AGENT_ROOTS,
  INSTALLATION_FILE,
  REPOSITORY_FILES,
  SKILL_ROOTS,
  SUPPORTED_HARNESSES,
  WORKFLOW_CONFIG_FILE,
} from "../../scripts/lib/constants.mjs";

export const projectRepository = "acme/service";
export const projectMaintainer = "operator";
export const applicationInstructions =
  "# Application instructions\n\nRun the local Python tests.\n";
export const applicationFilePath = "app/main.py";
export const applicationFileContent = "print('project owned')\n";
export const gitRevisionOfRunningCli = "c3".repeat(20);
export const unreachableGithubApi = "http://127.0.0.1:9";

const builtCliPath = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));
const packageManifestUrl = new URL("../../package.json", import.meta.url);
const sourceFilesSkippedWhenSnapshotting = new Set([".git"]);
const setupStateDirectory = ".git/grait-setup";
const gitStatusSnapshotKey = "git status --porcelain";
const sessionFile = "session.json";
const writerAppState = {
  name: "grait-coder",
  id: 11,
  slug: "grait-coder",
  clientId: "Iv1.writer",
  botUserId: 111,
};
const reviewerAppState = {
  name: "grait-reviewer",
  id: 12,
  slug: "grait-reviewer",
  clientId: "Iv1.reviewer",
  botUserId: 112,
};

/**
 * Reads the version of the package under test.
 * @returns {Promise<string>} The package version the built CLI reports.
 */
export async function readPackageVersion() {
  return JSON.parse(await readFile(packageManifestUrl, "utf8")).version;
}

/**
 * Builds an executable that imitates one native harness command line.
 * @param {object} behavior - How the fake harness answers its probes.
 * @param {string} behavior.statusArguments - Space-separated authentication status arguments.
 * @param {string} behavior.statusOutput - Text printed by the authentication status probe.
 * @param {number} behavior.statusExitCode - Exit code of the authentication status probe.
 * @param {number} behavior.versionExitCode - Exit code of the version probe.
 * @returns {string} Node script source.
 */
function buildFakeHarnessScript({
  statusArguments,
  statusOutput,
  statusExitCode,
  versionExitCode,
}) {
  return `#!/usr/bin/env node
const argumentsLine = process.argv.slice(2).join(" ");
if (argumentsLine === "--version") {
  console.log("fake harness 1.0.0");
  process.exit(${versionExitCode});
}
if (argumentsLine === ${JSON.stringify(statusArguments)}) {
  console.log(${JSON.stringify(statusOutput)});
  process.exit(${statusExitCode});
}
process.exit(${versionExitCode});
`;
}

/**
 * Describes how every fake harness answers for each readiness state.
 * @param {"codex"|"claude"|"copilot"} harness - Native harness name.
 * @param {"ready"|"unauthenticated"|"unavailable"} state - Simulated readiness.
 * @returns {string} Node script source for the harness executable.
 */
function describeFakeHarness(harness, state) {
  const loggedIn = state === "ready";
  const behaviors = {
    codex: {
      statusArguments: "login status",
      statusOutput: loggedIn ? "Logged in using ChatGPT" : "Not logged in",
    },
    claude: {
      statusArguments: "auth status",
      statusOutput: JSON.stringify(
        loggedIn ? { loggedIn: true, authMethod: "claude.ai" } : { loggedIn: false },
      ),
    },
    copilot: {
      statusArguments: "login status",
      statusOutput: "Copilot reports its status when it starts",
    },
  };
  const unavailable = state === "unavailable";
  return buildFakeHarnessScript({
    ...behaviors[harness],
    statusExitCode: loggedIn || harness === "copilot" ? 0 : 1,
    versionExitCode: unavailable ? 127 : 0,
  });
}

/**
 * Writes fake harness executables, and a GitHub CLI that has no credentials, into a directory.
 * @param {string} directory - Directory that will precede the real PATH.
 * @param {Object.<string, string>} harnessStates - Readiness of each harness, by harness name.
 * @returns {Promise<void>} Resolves when the executables exist.
 */
async function writeFakeCommands(directory, harnessStates) {
  await mkdir(directory, { recursive: true });
  for (const harness of SUPPORTED_HARNESSES)
    await writeFile(
      join(directory, harness),
      describeFakeHarness(harness, harnessStates[harness]),
      {
        mode: 0o755,
      },
    );
  await writeFile(join(directory, "gh"), "#!/bin/sh\necho 'gh: not logged in' >&2\nexit 1\n", {
    mode: 0o755,
  });
}

/**
 * Lists every file below a directory with its content digest.
 * @param {string} directory - Directory to walk.
 * @param {string} prefix - Path prefix to report for the walked directory.
 * @param {Map<string, string>} digests - Collected path to digest entries.
 * @param {Set<string>} skipped - Top-level entry names to skip.
 * @returns {Promise<void>} Resolves when the walk completes.
 */
async function collectFileDigests(directory, prefix, digests, skipped) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const entry of entries) {
    if (!prefix && skipped.has(entry.name)) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      await collectFileDigests(join(directory, entry.name), path, digests, skipped);
    else
      digests.set(
        path,
        createHash("sha256")
          .update(await readFile(join(directory, entry.name)))
          .digest("hex"),
      );
  }
}

/**
 * Groups the paths of a printed installation plan by their Added, Changed, and Removed headings.
 * @param {string} output - Plan text printed by a GRAIT command.
 * @returns {{Added: string[], Changed: string[], Removed: string[]}} Paths by heading.
 */
export function parsePlanPathGroups(output) {
  const groups = { Added: [], Changed: [], Removed: [] };
  let current;
  for (const line of output.split("\n")) {
    const heading = /^(Added|Changed|Removed):$/.exec(line);
    if (heading) current = groups[heading[1]];
    else if (current && /^ {2}\S/.test(line)) current.push(line.trim());
    else current = undefined;
  }
  return groups;
}

/**
 * Lists the files only one harness generates, such as its skills, role adapters, and instruction file.
 * @param {"codex"|"claude"|"copilot"} harness - Harness to describe.
 * @param {Object.<string, string[]>} pathsByHarness - Every generated path of each harness's fresh installation.
 * @returns {string[]} Paths that no other harness generates.
 */
export function listHarnessSpecificPaths(harness, pathsByHarness) {
  const otherPaths = new Set(
    SUPPORTED_HARNESSES.filter((other) => other !== harness).flatMap(
      (other) => pathsByHarness[other],
    ),
  );
  return pathsByHarness[harness].filter((path) => !otherPaths.has(path));
}

/**
 * Names the native directories and instruction file that GRAIT manages for a harness.
 * @param {"codex"|"claude"|"copilot"} harness - Harness to describe.
 * @returns {string[]} Skill root, agent root, and instruction file path.
 */
export function listManagedRoots(harness) {
  const instructionFiles = {
    codex: REPOSITORY_FILES.CODEX_CONFIG,
    claude: REPOSITORY_FILES.CLAUDE_INSTRUCTIONS,
    copilot: REPOSITORY_FILES.COPILOT_INSTRUCTIONS,
  };
  return [SKILL_ROOTS[harness], AGENT_ROOTS[harness], instructionFiles[harness]];
}

/**
 * Creates a Git project with GRAIT installed for one harness and a CLI that runs from it.
 * @param {module:node:test.TestContext} t - Test context for registering cleanup.
 * @param {object} [options] - Fixture variations.
 * @param {"codex"|"claude"|"copilot"} [options.harness="codex"] - Installed harness.
 * @param {Object.<string, string>} [options.harnessStates] - Readiness of each fake harness; all ready by default.
 * @param {string} [options.recordedVersion] - Version in the installation record; the running version by default.
 * @param {string} [options.recordedRevision] - Revision in the installation record; the running revision by default.
 * @param {Object.<string, string>} [options.userFiles] - User-owned files that exist before GRAIT is installed.
 * @returns {Promise<object>} The installed project and operations on it.
 */
export async function createInstalledProject(
  t,
  {
    harness = "codex",
    harnessStates = {},
    recordedVersion,
    recordedRevision = gitRevisionOfRunningCli,
    userFiles = {},
  } = {},
) {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "grait-harness-"));
  t.after(async () => {
    // A test can end while a directory is still read-only, which would block removal.
    execFileSync("chmod", ["-R", "u+w", temporaryDirectory]);
    await rm(temporaryDirectory, { recursive: true, force: true });
  });
  const projectRoot = join(temporaryDirectory, "project");
  const runningVersion = await readPackageVersion();
  const installedVersion = recordedVersion ?? runningVersion;
  const commandDirectory = join(temporaryDirectory, "commands");
  const readiness = Object.fromEntries(
    SUPPORTED_HARNESSES.map((name) => [name, harnessStates[name] ?? "ready"]),
  );
  await writeFakeCommands(commandDirectory, readiness);

  const packagePath = join(temporaryDirectory, "runtime/node_modules/grait");
  const installedCliPath = join(packagePath, "dist/cli.mjs");
  await mkdir(dirname(installedCliPath), { recursive: true });
  await copyFile(builtCliPath, installedCliPath);
  await writeFile(
    join(temporaryDirectory, "runtime/package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/grait": {
          resolved: `git+https://github.com/rodush/grait.git#${gitRevisionOfRunningCli}`,
        },
      },
    }),
  );

  const environment = {
    PATH: commandDirectory + delimiter + process.env.PATH,
    HOME: temporaryDirectory,
    TMPDIR: temporaryDirectory,
    GITHUB_API_URL: unreachableGithubApi,
  };
  const runGit = (...args) =>
    execFileSync("git", args, { cwd: projectRoot, env: environment, encoding: "utf8" }).trim();

  /**
   * Runs the installed GRAIT CLI against the project.
   * @param {string[]} args - CLI arguments after the target directory.
   * @param {object} [options] - Execution variations.
   * @param {NodeJS.ProcessEnv} [options.extraEnvironment] - Variables added to the environment.
   * @returns {{status: number|null, output: string}} Exit status and combined output.
   */
  const runGrait = (args, { extraEnvironment = {} } = {}) => {
    const result = spawnSync(process.execPath, [installedCliPath, "--cwd", projectRoot, ...args], {
      cwd: temporaryDirectory,
      env: { ...environment, ...extraEnvironment },
      encoding: "utf8",
      timeout: 60_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const readProjectFile = (path) => readFile(join(projectRoot, path), "utf8");
  const readOptionalProjectFile = (path) =>
    readProjectFile(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  const writeProjectFile = async (path, content) => {
    await mkdir(dirname(join(projectRoot, path)), { recursive: true });
    await writeFile(join(projectRoot, path), content);
  };

  /**
   * Generates the artifacts a fresh installation of a harness would write for the same inputs.
   * @param {"codex"|"claude"|"copilot"} targetHarness - Harness to generate for.
   * @returns {Promise<Object.<string, string>>} Generated artifact text by path.
   */
  const planFreshInstallation = async (targetHarness) => {
    const freshRoot = await mkdtemp(join(temporaryDirectory, "fresh-"));
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: freshRoot });
    for (const [path, content] of Object.entries({
      "AGENTS.md": applicationInstructions,
      ...userFiles,
    })) {
      await mkdir(dirname(join(freshRoot, path)), { recursive: true });
      await writeFile(join(freshRoot, path), content);
    }
    const { artifacts } = await planInstallation({
      root: freshRoot,
      repo: projectRepository,
      verifiedRevision: recordedRevision,
      version: installedVersion,
      harness: targetHarness,
      maintainers: [projectMaintainer],
      project: { name: "Service", context: "Workflow policy for Service." },
    });
    return artifacts;
  };

  await mkdir(projectRoot);
  runGit("init", "--quiet", "--initial-branch=main");
  for (const [path, content] of Object.entries({
    "AGENTS.md": applicationInstructions,
    [applicationFilePath]: applicationFileContent,
    ...userFiles,
  }))
    await writeProjectFile(path, content);
  const installedArtifacts = await planFreshInstallation(harness);
  for (const [path, content] of Object.entries(installedArtifacts))
    await writeProjectFile(path, content);
  runGit("add", "--all");
  runGit(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--quiet",
    "-m",
    "Installed GRAIT",
  );

  return {
    projectRoot,
    temporaryDirectory,
    harness,
    runningVersion,
    runGrait,
    runGit,
    readProjectFile,
    readOptionalProjectFile,
    writeProjectFile,
    planFreshInstallation,

    /**
     * Applies a change to the parsed workflow configuration and writes it back.
     * @param {function(object): void} change - Mutation applied to the parsed configuration.
     * @returns {Promise<void>} Resolves when the configuration is written.
     */
    updateWorkflowConfig: async (change) => {
      const config = JSON.parse(await readProjectFile(WORKFLOW_CONFIG_FILE));
      change(config);
      await writeProjectFile(WORKFLOW_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
    },

    /** @returns {Promise<object>} The parsed workflow configuration. */
    readWorkflowConfig: async () => JSON.parse(await readProjectFile(WORKFLOW_CONFIG_FILE)),

    /** @returns {Promise<object>} The parsed installation record. */
    readInstallationRecord: async () => JSON.parse(await readProjectFile(INSTALLATION_FILE)),

    /**
     * Digests every project file outside Git and the private setup state under Git metadata,
     * and records the Git status, so staged and unstaged differences from the start are compared.
     * @returns {Promise<Map<string, string>>} Content digest by path, and the Git status text.
     */
    snapshotProject: async () => {
      const digests = new Map();
      await collectFileDigests(projectRoot, "", digests, sourceFilesSkippedWhenSnapshotting);
      await collectFileDigests(
        join(projectRoot, setupStateDirectory),
        setupStateDirectory,
        digests,
        new Set(),
      );
      digests.set(gitStatusSnapshotKey, runGit("status", "--porcelain"));
      return digests;
    },

    /**
     * Mutates the private setup state while holding its lock.
     * @param {function(object): (void|Promise<void>)} change - Receives the state and the store.
     * @returns {Promise<void>} Resolves when the state is saved and the lock released.
     */
    updateSetupState: async (change) => {
      const { directory, state } = await SetupState.read(projectRepository, projectRoot);
      const store = new SetupState(directory, state);
      await store.acquire();
      try {
        await change(store.state, store);
        await store.save();
      } finally {
        await store.release();
      }
    },

    /** @returns {Promise<object>} The parsed private setup state. */
    readSetupState: async () =>
      JSON.parse(await readProjectFile(`${setupStateDirectory}/${sessionFile}`)),
  };
}

/**
 * Records verified publishing Apps in the private setup state, as `init` leaves them.
 * @param {object} project - Project created by createInstalledProject.
 * @returns {Promise<void>} Resolves when the Apps are recorded.
 */
export async function recordPublishingApps(project) {
  await project.updateSetupState((state) => {
    state.apps = { writer: { ...writerAppState }, reviewer: { ...reviewerAppState } };
    state.project = { owner: "acme", number: 3 };
  });
}

/**
 * Records a completed `grait activate` in the private setup state.
 * @param {object} project - Project created by createInstalledProject.
 * @returns {Promise<void>} Resolves when activation is recorded.
 */
export async function recordActivation(project) {
  await project.updateSetupState((state) => {
    state.activation = { fingerprint: "ab".repeat(32), enforcement: "active" };
    state.enabled = true;
  });
}

/**
 * Leaves a local worker reservation for an issue, as an interrupted worker would.
 * @param {object} project - Project created by createInstalledProject.
 * @param {number} issueNumber - Issue that holds the reservation.
 * @returns {Promise<void>} Resolves when the reservation exists.
 */
export async function reserveIssueLocally(project, issueNumber) {
  await project.updateSetupState((_state, store) => store.reserveIssue(issueNumber));
}

/**
 * Makes a directory read-only so that writing below it fails partway through an apply.
 * @param {string} directory - Directory to protect.
 * @returns {Promise<void>} Resolves when the directory rejects new entries.
 */
export async function makeDirectoryReadOnly(directory) {
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o555);
}

/**
 * Lets a directory accept new entries again.
 * @param {string} directory - Directory to restore.
 * @returns {Promise<void>} Resolves when the directory is writable.
 */
export async function makeDirectoryWritable(directory) {
  await chmod(directory, 0o755);
}

/**
 * Finds the printed lines that mention every given text, ignoring case.
 * @param {string} output - Command output.
 * @param {string[]} texts - Texts a line must all contain.
 * @returns {string[]} Matching lines.
 */
export function findLinesMentioning(output, texts) {
  return output
    .split("\n")
    .filter((line) => texts.every((text) => line.toLowerCase().includes(text.toLowerCase())));
}

/**
 * Checks that a command changed nothing in the project or its private state.
 * @param {object} project - Project created by createInstalledProject.
 * @param {Map<string, string>} before - Snapshot taken before the command.
 * @param {string} message - Failure message describing the command.
 * @returns {Promise<void>} Resolves when the project matches the snapshot.
 */
export async function assertProjectUnchanged(project, before, message) {
  assert.deepEqual(await project.snapshotProject(), before, message);
}

/**
 * Lists the generated paths of a fresh installation for every harness.
 * @param {object} project - Project created by createInstalledProject.
 * @returns {Promise<Object.<string, string[]>>} Generated paths by harness name.
 */
export async function listFreshPathsByHarness(project) {
  return Object.fromEntries(
    await Promise.all(
      SUPPORTED_HARNESSES.map(async (harness) => [
        harness,
        Object.keys(await project.planFreshInstallation(harness)),
      ]),
    ),
  );
}

/**
 * Reads the files that only one harness generates, as they are on disk now.
 * @param {object} project - Project created by createInstalledProject.
 * @param {"codex"|"claude"|"copilot"} harness - Harness whose files to read.
 * @returns {Promise<Object.<string, string|null>>} File text by path, or null where the file is absent.
 */
export async function readHarnessSpecificFiles(project, harness) {
  const paths = listHarnessSpecificPaths(harness, await listFreshPathsByHarness(project));
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (path) => [path, await project.readOptionalProjectFile(path)]),
    ),
  );
}

/**
 * Inserts a line just inside the first GRAIT-managed Markdown block of a file.
 * @param {string} content - File text with a managed Markdown block.
 * @param {string} line - Text to place inside the block.
 * @returns {string} File text with the line inside the block.
 */
export function insertLineInsideManagedBlock(content, line) {
  return content.replace(/(<!-- grait:policy:start version=[^\r\n]+ -->\r?\n)/, `$1${line}\n`);
}

/**
 * Checks a completed switch: the target's files are generated as a fresh installation would,
 * the previous harness's files are untouched, and the records point to the target.
 * @param {object} project - Project created by createInstalledProject.
 * @param {"codex"|"claude"|"copilot"} targetHarness - Harness after the switch.
 * @param {Object.<string, string|null>} previousFiles - Previous harness's files before the switch.
 * @returns {Promise<void>} Resolves when the project matches the expectation.
 */
export async function assertSwitchedKeepingPreviousFiles(project, targetHarness, previousFiles) {
  const target = await project.planFreshInstallation(targetHarness);
  const projectOwnedGeneratedPaths = [WORKFLOW_CONFIG_FILE, INSTALLATION_FILE];
  for (const [path, content] of Object.entries(target)) {
    if (projectOwnedGeneratedPaths.includes(path)) continue;
    assert.equal(
      await project.readProjectFile(path),
      content,
      `Generate ${path} for ${targetHarness}`,
    );
  }
  for (const [path, content] of Object.entries(previousFiles))
    assert.equal(
      await project.readOptionalProjectFile(path),
      content,
      `Keep ${path} exactly as it was`,
    );
  const record = await project.readInstallationRecord();
  const targetRecord = JSON.parse(target[INSTALLATION_FILE]);
  assert.equal(record.harness, targetHarness);
  assert.equal((await project.readWorkflowConfig()).engine, targetHarness);
  for (const path of Object.keys(targetRecord.artifacts))
    assert.deepEqual(
      record.artifacts[path],
      artifactOwnership(path, await project.readProjectFile(path)),
      `Record ownership of ${path} from the written content`,
    );
  const { harness: _previous, artifacts: _owned, ...recordFields } = record;
  const { harness: _target, artifacts: _targetOwned, ...targetFields } = targetRecord;
  assert.deepEqual(recordFields, targetFields);
  const validation = project.runGrait(["validate"]);
  assert.equal(validation.status, 0, validation.output);
}
