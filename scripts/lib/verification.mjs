import { lstat, mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { packageResource, bundledRuntime, runtimeFile } from "./runtime-resources.mjs";
import { command, withoutCredentials } from "./setup-process.mjs";
import { isTestPath, validateEvidence } from "./tdd.mjs";
import {
  INTERNAL_FLAGS,
  MAX_REPORTED_INFRASTRUCTURE_ERRORS,
  TDD_STAGES,
  TEST_FILES_PLACEHOLDER,
} from "./constants.mjs";

/**
 * Confirms the configured application test runner is usable.
 * @param {object} runner Configured test runner.
 * @returns {void}
 * @throws {Error} If the command, file selection, or optional install arguments are invalid.
 */
export function assertApplicationRunner(runner) {
  if (
    !Array.isArray(runner?.command) ||
    runner.command.some((arg) => typeof arg !== "string") ||
    !runner.command[0]?.trim()
  )
    throw new Error(
      "Configure tdd.runner.command in workflow.config.json with the application's test adapter command before verification",
    );
  const selections = runner.command.filter((arg) => arg.includes(TEST_FILES_PLACEHOLDER));
  if (
    selections.length > 1 ||
    selections.some((arg) => arg !== TEST_FILES_PLACEHOLDER) ||
    runner.command[0] === TEST_FILES_PLACEHOLDER
  )
    throw new Error(`Use ${TEST_FILES_PLACEHOLDER} once as a separate test adapter argument`);
  if (
    runner.filePatterns !== undefined &&
    (!selections.length ||
      !Array.isArray(runner.filePatterns) ||
      !runner.filePatterns.length ||
      runner.filePatterns.some(
        (pattern) => typeof pattern !== "string" || !pattern.trim() || pattern.startsWith("/"),
      ))
  )
    throw new Error("Configure tdd.runner.filePatterns as repository-relative focused test globs");
  const install = runner.install ?? [];
  if (!Array.isArray(install) || install.some((arg) => typeof arg !== "string"))
    throw new Error(
      "Configure tdd.runner.install in workflow.config.json as an optional argument array",
    );
}

/**
 * Lists the focused test files that exist at `head` and changed since `baseline`.
 * @param {object} options Verification root, exact commits, and workflow config.
 * @returns {Promise<string[]>} Changed focused test files, possibly none.
 */
export async function changedTestFiles({ root, baseline, head, config, git = command }) {
  const { stdout } = await git(
    "git",
    ["diff", "--no-renames", "--diff-filter=ACMT", "--name-only", "-z", baseline, head],
    { cwd: root, env: { ...withoutCredentials(), GIT_NO_REPLACE_OBJECTS: "1" } },
  );
  return runnableTestFiles(stdout.split("\0"), config);
}

/**
 * Keeps the test paths the focused runner executes.
 * @param {string[]} paths Repository-relative paths.
 * @param {object} config Workflow configuration.
 * @returns {string[]} Test files the configured runner selects.
 */
export function runnableTestFiles(paths, config) {
  const patterns = config.tdd.runner.filePatterns;
  return paths.filter(
    (file) =>
      isTestPath(file, config) &&
      (!patterns || patterns.some((pattern) => matchesGlob(file, pattern))),
  );
}

/**
 * Selects the changed test files for focused verification.
 * @param {object} options Verification root, baseline, Red head, and workflow config.
 * @returns {Promise<string[]>} Changed test files selected for focused verification.
 * @throws {Error} If no accepted test files were changed at the Red head.
 */
export async function selectTestFiles({ root, baseline, redHead, config, git = command }) {
  const files = await changedTestFiles({ root, baseline, head: redHead, config, git });
  if (!files.length)
    throw new Error("Focused verification requires changed acceptance test files at the Red head");
  return files;
}

/**
 * Captures the test files used by the verification baseline.
 * @param {string} cwd Snapshot root directory.
 * @param {string[]} testFiles Repository-relative test paths.
 * @param {boolean} allowMissing Whether absent baseline test files may be skipped.
 * @returns {Promise<string[]>} Test paths present as regular files.
 */
async function snapshotTestFiles(cwd, testFiles, allowMissing) {
  const files = [];
  for (const path of testFiles) {
    const entry = await lstat(join(cwd, path)).catch((error) => {
      if (allowMissing && error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry) continue;
    if (!entry.isFile()) throw new Error("Focused test paths must resolve to regular files");
    files.push(path);
  }
  return files;
}

/**
 * Runs the configured test adapter in an isolated snapshot of a commit.
 * @param {object} options Checkout, scratch directory, runner, exact commit, snapshot label, and focused files.
 * @param {boolean} [options.allowMissing=false] Whether focused files absent from the snapshot are skipped.
 * @returns {Promise<object>} Sanitized test adapter report for the snapshot.
 * @throws {Error} If the snapshot or the adapter report is invalid.
 */
async function runSnapshot({ root, temporary, runner, sha, name, files, allowMissing = false }) {
  const focused = runner.command.includes(TEST_FILES_PLACEHOLDER);
  const cwd = join(temporary, name);
  await mkdir(cwd);
  const archive = join(temporary, `${name}.tar`);
  await command("git", ["archive", "--format=tar", `--output=${archive}`, sha], {
    cwd: root,
    env: { ...withoutCredentials(), GIT_NO_REPLACE_OBJECTS: "1" },
  });
  await command("tar", ["-xf", archive, "-C", cwd]);
  const selected = focused ? await snapshotTestFiles(cwd, files, allowMissing) : [];
  if (focused && !selected.length) return { passed: [], failed: [], infrastructureErrors: [] };
  const home = join(temporary, `${name}-home`);
  await mkdir(home);
  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    NPM_CONFIG_CACHE: join(home, "npm-cache"),
    NPM_CONFIG_USERCONFIG: join(home, "npmrc"),
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
    NPM_CONFIG_MIN_RELEASE_AGE: "3",
    CI: "true",
  };
  if (runner.install?.length)
    await command(runner.install[0], runner.install.slice(1), { cwd, env });
  const args = runner.command.flatMap((arg) => {
    if (arg === TEST_FILES_PLACEHOLDER) return selected;
    if (focused && arg === "{nodeAdapter}")
      return bundledRuntime
        ? [runtimeFile, INTERNAL_FLAGS.NODE_ADAPTER, INTERNAL_FLAGS.LITERAL_FILES]
        : [packageResource("scripts/adapters/node-suite.mjs"), INTERNAL_FLAGS.LITERAL_FILES];
    if (bundledRuntime && arg.includes("{nodeAdapter}")) {
      if (arg !== "{nodeAdapter}")
        throw new Error("Use {nodeAdapter} as a separate command argument");
      return [runtimeFile, INTERNAL_FLAGS.NODE_ADAPTER];
    }
    return [arg.replaceAll("{nodeAdapter}", packageResource("scripts/adapters/node-suite.mjs"))];
  });
  const result = await command(args[0], args.slice(1), { cwd, env, allowFailure: true });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      "Test adapter must emit one bounded JSON report; raw test output is not handed to implementation",
    );
  }
  if (
    !Array.isArray(report.passed) ||
    !Array.isArray(report.failed) ||
    !Array.isArray(report.infrastructureErrors) ||
    Buffer.byteLength(result.stdout) > 100000
  )
    throw new Error("Test adapter returned an invalid report");
  if (
    ![0, 1].includes(result.code) ||
    (result.code === 0) !== (!report.failed.length && !report.infrastructureErrors.length)
  )
    throw new Error("Test adapter report disagrees with its exit status");
  // Publish only explicitly public adapter observations, never arbitrary report fields.
  const { sanitizeObservation } = await import("../adapters/test-observation.mjs");
  return {
    passed: report.passed,
    failed: report.failed.map((test) => ({
      id: test.id,
      kind: test.kind,
      ...(test.observation ? { observation: sanitizeObservation(test.observation) } : {}),
    })),
    infrastructureErrors: report.infrastructureErrors,
  };
}

/**
 * Lists the test identities a report executed.
 * @param {object} report Sanitized test adapter report.
 * @returns {string[]} Passed and failed test identities.
 */
function executedIds(report) {
  return [...report.passed, ...report.failed.map((test) => test.id)];
}

/**
 * Compares the tests that edited test files define at the candidate with the accepted ones.
 * An ID absent from the reference and the trusted default branch is new; an ID the candidate
 * drops is removed unless the trusted default branch removed it too.
 * @param {object} options Checkout, runner, edited test files, and exact commits.
 * @param {string} options.reference Commit whose tests were accepted.
 * @param {string} [options.trusted] Default-branch tip merged since the reference, when any.
 * @param {string[]} [options.retained] Test IDs that must never be removed, such as the Red IDs.
 * @returns {Promise<{added: string[], removed: string[]}>} New and removed test identities.
 * @throws {Error} If the reference tests cannot be enumerated.
 */
export async function compareTestIds({
  root,
  runner,
  files,
  reference,
  head,
  trusted,
  retained = [],
}) {
  assertApplicationRunner(runner);
  const temporary = await mkdtemp(join(tmpdir(), "grait-test-ids-"));
  try {
    const options = { root, temporary, runner, files, allowMissing: true };
    const [accepted, candidate, upstream] = await Promise.all([
      runSnapshot({ ...options, sha: reference, name: "reference" }),
      runSnapshot({ ...options, sha: head, name: "candidate" }),
      trusted && runSnapshot({ ...options, sha: trusted, name: "trusted" }),
    ]);
    if (accepted.infrastructureErrors.length)
      throw new Error(
        `Accepted tests at ${reference} could not be enumerated: ${accepted.infrastructureErrors.slice(0, MAX_REPORTED_INFRASTRUCTURE_ERRORS).join("; ")}`,
      );
    const acceptedIds = new Set(executedIds(accepted));
    const candidateIds = new Set(executedIds(candidate));
    // A trusted snapshot may not import PR code; the identities it does execute still count.
    const upstreamIds = new Set(upstream ? executedIds(upstream) : []);
    return {
      added: [...candidateIds].filter((id) => !acceptedIds.has(id) && !upstreamIds.has(id)),
      removed: [...acceptedIds].filter(
        (id) =>
          !candidateIds.has(id) && (!upstream || upstreamIds.has(id) || retained.includes(id)),
      ),
    };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

// Runs committed snapshots, not the mutable agent checkout. This strips process
// credentials but is not an OS sandbox: use an isolated host for untrusted tests.
/**
 * Verifies the accepted commit snapshots for the requested phase.
 * @param {object} options Accepted commit, issue, phase, runner, and test-selection data.
 * @param {string[]} [options.inheritedTestFiles] Focused tests a default-branch merge brought in; only the candidate runs them.
 * @returns {Promise<object>} Sanitized verification report bound to the accepted commits.
 * @throws {Error} If snapshots, runner output, or phase evidence is invalid.
 */
export async function verifyCommits({
  root,
  head,
  baseline,
  phase,
  expectedFailures,
  inheritedTestFiles = [],
  issue,
  acceptanceDigest,
  runner,
  testFiles,
}) {
  if (
    ![head, baseline].every((sha) => /^[a-f0-9]{40}$/.test(sha)) ||
    ![TDD_STAGES.RED, TDD_STAGES.GREEN].includes(phase)
  )
    throw new Error("Verification needs exact committed SHAs and red/green phase");
  assertApplicationRunner(runner);
  const focused = runner.command.includes(TEST_FILES_PLACEHOLDER);
  if (focused && !testFiles?.length)
    throw new Error("Focused verification requires a nonempty committed test selection");
  const temporary = await mkdtemp(join(tmpdir(), "grait-verification-"));
  const binding = { issue, acceptanceDigest, head, baseline, phase, ...(focused && { testFiles }) };
  try {
    /**
     * Runs one snapshot of this verification.
     * @param {string} sha Exact commit SHA to archive.
     * @param {string} name Snapshot label used for the working directory and report.
     * @param {string[]} [files] Focused test files to run in the snapshot.
     * @returns {Promise<object>} Test adapter report for the snapshot.
     */
    const run = (sha, name, files = testFiles) =>
      runSnapshot({
        root,
        temporary,
        runner,
        sha,
        name,
        files,
        allowMissing: phase === TDD_STAGES.RED && name === "baseline",
      });
    const base = await run(baseline, "baseline");
    if (phase === TDD_STAGES.GREEN)
      validateEvidence(
        { ...base, ...binding, phase: TDD_STAGES.RED, baselinePassed: true },
        { ...binding, phase: TDD_STAGES.RED, expectedFailures },
      );
    else if (base.passed.length || base.failed.length || base.infrastructureErrors.length)
      validateEvidence(
        { ...base, ...binding, phase: TDD_STAGES.GREEN, baselinePassed: true },
        { ...binding, phase: TDD_STAGES.GREEN },
      );
    const candidateFiles =
      focused && phase === TDD_STAGES.GREEN
        ? [...new Set([...testFiles, ...inheritedTestFiles])]
        : testFiles;
    const report = {
      ...(await run(head, "candidate", candidateFiles)),
      ...binding,
      baselinePassed: true,
    };
    validateEvidence(report, { ...binding, expectedFailures });
    return report;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
