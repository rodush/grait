import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutCredentials } from "./setup-process.mjs";
import { assertRoleChanges, assertTddWriteScopes, isTestPath, validateEvidence } from "./tdd.mjs";
import {
  assertApplicationRunner,
  changedTestFiles,
  compareTestIds,
  runnableTestFiles,
  selectTestFiles,
} from "./verification.mjs";
import {
  NO_CREDENTIAL_HELPERS,
  ROLES,
  TDD_STAGES,
  TEST_FILES_PLACEHOLDER,
  TOKEN_CREDENTIAL_HELPER,
} from "./constants.mjs";
import { repositoryCloneUrl } from "./naming.mjs";

/**
 * Makes exact GitHub commits available to read in the coordinator checkout.
 * @param {object} options Git runner, checkout, and repository credentials.
 * @param {string[]} remoteCommits Exact GitHub object IDs.
 * @returns {Promise<function(string[], boolean=):Promise<object>>} A credential-free Git command runner.
 */
export async function reviewGit({ root, git, repo, token }, remoteCommits) {
  const env = {
    ...withoutCredentials(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  /**
   * Reads objects without credentials and ignores local replacement refs.
   * @param {string[]} args Git command arguments.
   * @param {boolean} [allowFailure=false] Whether nonzero status is expected by the caller.
   * @returns {Promise<object>} Git command result.
   */
  const run = (args, allowFailure = false) => git("git", args, { cwd: root, env, allowFailure });
  const available = await Promise.all(
    remoteCommits.map((sha) => run(["cat-file", "-e", `${sha}^{commit}`], true)),
  );
  if (available.some(({ code }) => code !== 0))
    await git(
      "git",
      [
        ...NO_CREDENTIAL_HELPERS,
        ...TOKEN_CREDENTIAL_HELPER,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        repositoryCloneUrl(repo),
        ...remoteCommits,
      ],
      { cwd: root, env: { ...env, GH_TOKEN: token } },
    );

  return run;
}

/**
 * Finds the unique shared ancestor of the PR head and a trusted base revision.
 * @param {function(string[], boolean=):Promise<object>} run Credential-free Git command runner.
 * @param {string} base Exact base SHA.
 * @param {string} head Exact PR head SHA.
 * @param {string} [context] Diagnostic context for ambiguous ancestry.
 * @returns {Promise<string>} The unique merge base.
 */
async function reviewMergeBase(run, base, head, context = "against the trusted base") {
  const result = await run(["merge-base", "--all", base, head], true);
  const sha = result.stdout.trim();
  if (result.code !== 0 || !/^[a-f0-9]{40}$/.test(sha))
    throw new Error(`Review recovery found ambiguous ancestry ${context}`);
  return sha;
}

/**
 * Lists paths changed between exact snapshots without rename detection.
 * @param {function(string[], boolean=):Promise<object>} run Credential-free Git command runner.
 * @param {string} from Starting commit SHA.
 * @param {string} to Ending commit SHA.
 * @returns {Promise<string[]>} Repository-relative paths on both sides of any rename.
 */
async function reviewChangedPaths(run, from, to) {
  const result = await run([
    "diff",
    "--no-renames",
    "--ignore-submodules=none",
    "--name-only",
    "-z",
    from,
    to,
  ]);
  return result.stdout.split("\0").filter(Boolean);
}

/**
 * Extracts all paths involved in replay conflicts, including directory conflicts
 * that Git reports only in its structured messages.
 * @param {string[]} fields Fields after the replay tree ID, split on NUL.
 * @returns {Set<string>} Paths involved in a conflict.
 */
function replayConflictPaths(fields) {
  const separator = fields.indexOf("");
  if (separator === -1) throw new Error("Missing Git conflict records");
  const paths = new Set(fields.slice(0, separator));
  const trailerIndex = fields.length - 1;
  let submoduleConflict = false;
  for (let index = separator + 1; index < trailerIndex;) {
    const countField = fields[index++];
    const pathCount = Number(countField);
    const typeIndex = index + pathCount;
    if (
      !/^[1-9][0-9]*$/.test(countField) ||
      !Number.isSafeInteger(pathCount) ||
      typeIndex + 1 >= trailerIndex
    )
      throw new Error("Invalid Git conflict record");
    const type = fields[typeIndex];
    const recordPaths = fields.slice(index, typeIndex);
    if (!type || recordPaths.includes("")) throw new Error("Invalid Git conflict record");
    if (type !== "Auto-merging") for (const path of recordPaths) paths.add(path);
    if (/^CONFLICT \(submodule[ )]/.test(type)) submoduleConflict = true;
    index = typeIndex + 2;
  }
  // Older Git appends an unframed submodule advisory after all structured records.
  const trailer = fields[trailerIndex];
  if (
    trailer &&
    (!submoduleConflict ||
      !/^Recursive merging with submodules currently only supports trivial cases\.\r?\n/.test(
        trailer,
      ) ||
      !/ - commit the resulting index in the superproject\r?\n$/.test(trailer))
  )
    throw new Error("Unexpected output after Git conflict records");
  if (!paths.size) throw new Error("Git did not identify the conflicted paths");
  return paths;
}

/**
 * Replays a merge with the supplied attribute source. Resolving a conflicted test path, including by
 * keeping one side, is part of the merge; other edits inside the merge count as authored.
 * @param {object} options Isolated Git runner, merge commits, and trusted test scope.
 * @param {Set<string>} [options.resolvableConflicts] Conflicts a person resolved; other test conflicts are refused.
 * @returns {Promise<{edited: string[], conflicts: Set<string>}>} Paths the merge changes beyond the clean replay, resolved conflicts included, and the replay's conflicts.
 */
async function assertReplayedTestPaths({
  replay,
  commit,
  parent,
  upstream,
  attributeSource,
  config,
  resolvableConflicts,
}) {
  const context =
    attributeSource === parent ? commit : `${commit} under trusted upstream attributes`;
  const { code, stdout: result } = await replay(
    [
      `--attr-source=${attributeSource}`,
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--messages",
      "-z",
      parent,
      upstream,
    ],
    true,
  );
  const [tree, ...fields] = result.split("\0");
  let conflicts;
  try {
    if ((code !== 0 && code !== 1) || !/^[a-f0-9]{40}$/.test(tree))
      throw new Error("Git did not produce a merge tree");
    conflicts = code === 1 ? replayConflictPaths(fields) : new Set();
  } catch (error) {
    throw new Error(
      `Review recovery could not replay merge ${context}: ${error.message}. Use Git 2.41 or newer and reconcile the merge with the maintainer`,
    );
  }
  const hidden =
    resolvableConflicts &&
    [...conflicts].find((path) => isTestPath(path, config) && !resolvableConflicts.has(path));
  if (hidden)
    throw new Error(
      `Acceptance test conflict in trusted merge ${context} at ${JSON.stringify(hidden)} was hidden by the candidate's merge attributes. Reconcile this candidate with a fresh tester handoff`,
    );
  return { edited: await reviewChangedPaths(replay, tree, commit), conflicts };
}

/**
 * Verifies each two-parent merge without consulting the coordinator's working
 * tree or invoking local merge drivers. The replay writes only temporary Git objects.
 * @param {object} options Git runner, merge history, and trusted test scope.
 * @returns {Promise<Map<string, string[]>>} Paths each merge commit edits beyond Git's clean replay.
 */
async function assertMergedTestProvenance({ git, run, merges, config }) {
  const { stdout } = await run(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const objects = stdout.replace(/\r?\n$/, "");
  const scratch = await mkdtemp(join(tmpdir(), "grait-review-merge-"));
  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    HOME: scratch,
    XDG_CONFIG_HOME: scratch,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
  };
  /** @type {function(string[], boolean=):Promise<object>} */
  const replay = (args, allowFailure = false) =>
    git("git", args, { cwd: scratch, env, allowFailure });
  const edits = new Map();
  try {
    await replay(["init", "--bare", "--template="]);
    for (const [commit, parent, upstream] of merges) {
      const options = { replay, commit, parent, upstream, config };
      const { edited, conflicts } = await assertReplayedTestPaths({
        ...options,
        attributeSource: parent,
      });
      edits.set(commit, edited);
      const { code } = await replay(
        [
          "diff",
          "--quiet",
          "--no-ext-diff",
          "--no-renames",
          "--ignore-submodules=none",
          parent,
          upstream,
          "--",
          ".gitattributes",
          ":(glob)**/.gitattributes",
        ],
        true,
      );
      if (code !== 0 && code !== 1)
        throw new Error(
          `Review recovery could not compare Git attributes for merge ${commit}. Reconcile the merge with the maintainer`,
        );
      // The first parent's attributes may include candidate-authored merge rules.
      if (code === 1)
        await assertReplayedTestPaths({
          ...options,
          attributeSource: upstream,
          resolvableConflicts: conflicts,
        });
    }
    return edits;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Lists the paths authored in each first-parent step from an accepted snapshot to the candidate.
 * Merges must come from the trusted default branch and contribute only their edits beyond Git's
 * clean replay; what a merge inherits unchanged from the default branch is not authored.
 * @param {object} options Git runner, exact ancestry and trusted test scope.
 * @returns {Promise<string[]>} Repository-relative paths authored since the accepted snapshot.
 */
async function authoredPathsSince({ git, run, head, previousHead, base, config }) {
  const { stdout } = await run([
    "rev-list",
    "--first-parent",
    "--parents",
    `${previousHead}..${head}`,
  ]);
  const revisions = stdout
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  if (revisions.at(-1)?.[1] !== previousHead)
    throw new Error("Review recovery requires the previous Green head in the candidate ancestry");
  const merges = [];
  const authored = new Set();
  for (const [commit, parent, upstream, ...otherParents] of revisions) {
    if (otherParents.length)
      throw new Error(
        `Review recovery found unexpected parents in merge ${commit}. Reconcile the candidate history with the maintainer`,
      );
    if (upstream) {
      if ((await run(["merge-base", "--is-ancestor", upstream, base], true)).code !== 0)
        throw new Error(
          `Review recovery found merge ${commit} outside trusted default-branch ancestry. Reconcile the candidate history with the maintainer`,
        );
      await reviewMergeBase(
        run,
        parent,
        upstream,
        `in merge ${commit}. Reconcile the candidate history with the maintainer`,
      );
      merges.push([commit, parent, upstream]);
      continue;
    }
    for (const path of await reviewChangedPaths(run, parent, commit)) authored.add(path);
  }
  if (merges.length)
    for (const edited of (await assertMergedTestProvenance({ git, run, merges, config })).values())
      for (const path of edited) authored.add(path);
  return [...authored];
}

/**
 * Lists the paths an implementer changed since the accepted Red head. Merges from the trusted
 * default branch contribute only their edits beyond Git's clean replay, including conflict
 * resolutions, so inherited tests do not count as implementer edits.
 * @param {object} options Checkout, Git runner, repository credentials, trusted config, and exact commits.
 * @param {function(): Promise<string>} options.resolveBase Resolves the trusted default-branch tip.
 * @returns {Promise<{paths: string[], trustedBase: string=}>} Authored paths, and the trusted default-branch tip when the range merges it.
 */
export async function implementerChangedPaths({
  root,
  git,
  repo,
  token,
  config,
  resolveBase,
  redHead,
  head,
}) {
  const local = await reviewGit({ root, git, repo, token }, []);
  if (!(await local(["rev-list", "--merges", `${redHead}..${head}`])).stdout.trim())
    return { paths: await reviewChangedPaths(local, redHead, head) };
  const base = await resolveBase();
  const run = await reviewGit({ root, git, repo, token }, [base]);
  return {
    paths: await authoredPathsSince({ git, run, head, previousHead: redHead, base, config }),
    trustedBase: base,
  };
}

/**
 * Refuses authored test edits that add test IDs, which need a tester Red. Other edits to existing
 * tests are decided by the accepted tests passing at the candidate.
 * @param {object} options Checkout, runner config, authored test paths, and exact commits.
 * @param {string} options.reference Commit whose tests were accepted.
 * @param {string} [options.trustedBase] Default-branch tip merged since the reference, when any.
 * @param {string} options.remedy How to record the Red the change needs.
 * @returns {Promise<void>}
 * @throws {Error} If an authored test file is new or adds test IDs.
 */
export async function assertExistingTestEdits({
  root,
  git,
  config,
  tests,
  reference,
  head,
  trustedBase,
  remedy,
}) {
  if (!tests.length) return;
  const run = await reviewGit({ root, git }, []);
  for (const path of tests) {
    const exists = async (sha) =>
      (await run(["cat-file", "-e", `${sha}:${path}`], true)).code === 0;
    if ((await exists(head)) && !(await exists(reference)))
      throw new Error(`New test file ${JSON.stringify(path)} needs a Red; ${remedy}`);
  }
  const runner = config.tdd.runner;
  const focused = runner.command.includes(TEST_FILES_PLACEHOLDER);
  const files = focused ? runnableTestFiles(tests, config) : undefined;
  if (focused && !files.length) return;
  const added = await compareTestIds({
    root,
    runner,
    files,
    reference,
    head,
    // Default-branch IDs count only when the merged range changed an edited test file.
    trusted:
      trustedBase && (await upstreamChanged({ run, reference, trustedBase, tests }))
        ? trustedBase
        : undefined,
  });
  if (added.length)
    throw new Error(`Test IDs added without a Red (${added.join(", ")}); ${remedy}`);
}

/**
 * Reports whether the default branch changed any of the paths since it last met the reference.
 * @param {object} options Git runner, exact commits, and repository-relative paths.
 * @returns {Promise<boolean>} Whether the trusted tip differs from the merge base on the paths.
 * @throws {Error} If Git cannot compare the commits.
 */
async function upstreamChanged({ run, reference, trustedBase, tests }) {
  const base = await reviewMergeBase(run, reference, trustedBase, "for the merged test files");
  const { code } = await run(
    ["diff", "--quiet", "--no-ext-diff", "--no-renames", base, trustedBase, "--", ...tests],
    true,
  );
  if (code !== 0 && code !== 1)
    throw new Error(`Could not compare merged test files between ${base} and ${trustedBase}`);
  return code === 1;
}

/**
 * Enforces the previous claim's implementation write boundaries for an exempt candidate.
 * @param {object} options Repository, exact comparison commits, and trusted workflow configuration.
 * @returns {Promise<void>} Resolves when all PR-specific paths are within the implementation scope.
 */
export async function assertExemptReviewScope({ root, git, repo, token, config, head, base }) {
  const run = await reviewGit({ root, git, repo, token }, [base, head]);
  const paths = await reviewChangedPaths(run, await reviewMergeBase(run, base, head), head);
  try {
    assertRoleChanges(
      paths.map((filename) => ({ filename })),
      ROLES.IMPLEMENTER,
      config,
    );
  } catch (error) {
    throw new Error(
      `TDD-exempt PR-specific changes are outside the authorized scope: ${error.message}`,
    );
  }
}

/**
 * Proves an advancing default branch preserves the comparison covered by a formal review.
 * @param {object} options Git runner, repository credentials, and exact comparison commits.
 * @returns {Promise<boolean>} Whether the base fast-forward leaves the unique merge base unchanged.
 */
export async function preservesReviewComparison({
  root,
  git,
  repo,
  token,
  head,
  base,
  reviewedBase,
}) {
  const run = await reviewGit({ root, git, repo, token }, [reviewedBase, base, head]);
  if ((await run(["merge-base", "--is-ancestor", reviewedBase, base], true)).code !== 0)
    return false;
  const [reviewedMergeBase, currentMergeBase] = await Promise.all([
    reviewMergeBase(run, reviewedBase, head),
    reviewMergeBase(run, base, head),
  ]);
  return reviewedMergeBase === currentMergeBase;
}

/**
 * A review-recovery refusal that a tester-first correction cycle on the refused head can resolve.
 */
export class CorrectableReviewError extends Error {}

/**
 * Verifies a descendant of the previously accepted Green revision against the trusted base and Red snapshot.
 * @param {object} options Exact commits, accepted handoff, trusted config, and verification dependencies.
 * @param {number} options.pr Pull request number used in the correction command.
 * @returns {Promise<object>} Refreshed handoff with the original evidence hashes and new Green evidence.
 * @throws {CorrectableReviewError} If Green fails or test IDs changed on the candidate.
 */
export async function verifyReviewCandidate({
  root,
  git,
  verify,
  repo,
  token,
  config,
  head,
  base,
  tdd,
  pr,
}) {
  assertTddWriteScopes(config);
  const runner = config.tdd.runner;
  assertApplicationRunner(runner);
  const run = await reviewGit({ root, git, repo, token }, [base, head]);

  if ((await run(["merge-base", "--is-ancestor", tdd.redHead, tdd.head], true)).code !== 0)
    throw new Error("Review recovery cannot establish the accepted Red ancestry");

  const previousPaths = new Set(
    await reviewChangedPaths(run, await reviewMergeBase(run, base, tdd.head), tdd.head),
  );
  const candidatePaths = await reviewChangedPaths(
    run,
    await reviewMergeBase(run, base, head),
    head,
  );
  const previouslyChangedTests = new Set(
    [...previousPaths].filter((path) => isTestPath(path, config)),
  );
  const authored = await authoredPathsSince({
    git,
    run,
    head,
    previousHead: tdd.head,
    base,
    config,
  });
  const newTest = candidatePaths.find(
    (path) => isTestPath(path, config) && !previouslyChangedTests.has(path),
  );
  if (newTest)
    throw new Error(
      `Acceptance tests changed at new PR-specific path ${JSON.stringify(newTest)}. Reconcile this candidate with a fresh tester handoff`,
    );
  for (const filename of candidatePaths) {
    if (!previousPaths.has(filename) && !/\.(?:md|mdx|rst|adoc|org)$/i.test(filename))
      throw new Error(
        `PR-specific changes introduced an unverified path outside the accepted scope: ${filename}`,
      );
    const role = isTestPath(filename, config) ? ROLES.TESTER : ROLES.IMPLEMENTER;
    try {
      assertRoleChanges([{ filename }], role, config);
    } catch (error) {
      throw new Error(`PR-specific changes are outside the authorized scope: ${error.message}`);
    }
  }

  const testFiles = runner.command.includes(TEST_FILES_PLACEHOLDER)
    ? await selectTestFiles({
        root,
        baseline: tdd.baseline,
        redHead: tdd.redHead,
        config,
        git,
      })
    : undefined;
  if (tdd.testFiles && JSON.stringify(tdd.testFiles) !== JSON.stringify(testFiles))
    throw new Error("Focused test selection changed since Red. Reconcile the tester handoff");
  const verification = {
    root,
    issue: tdd.issue,
    acceptanceDigest: tdd.acceptanceDigest,
    head,
    baseline: tdd.redHead,
    phase: TDD_STAGES.GREEN,
    expectedFailures: tdd.expectedFailures,
    runner,
    testFiles,
  };
  const merged = (await run(["rev-list", "--merges", `${tdd.head}..${head}`])).stdout.trim();
  await assertExistingTestEdits({
    root,
    git,
    config,
    tests: authored.filter((path) => isTestPath(path, config)),
    reference: tdd.head,
    head,
    trustedBase: merged ? base : undefined,
    remedy: "reconcile this candidate with a fresh tester handoff",
  });
  let evidence;
  try {
    // Tests a default-branch merge brought in since the accepted Red must pass too.
    const inheritedTestFiles = testFiles
      ? await changedTestFiles({ root, baseline: tdd.redHead, head, config, git })
      : [];
    evidence = validateEvidence(
      await verify({ ...verification, inheritedTestFiles }),
      verification,
    );
  } catch (error) {
    throw new CorrectableReviewError(
      `Green failed on PR head ${head}: ${error.message}. Fix it on the branch, or start a correction cycle with grait orchestrator next --issue ${tdd.issue} --pr ${pr} --ci`,
    );
  }
  return { ...tdd, head, evidence: [...tdd.evidence, evidence] };
}
