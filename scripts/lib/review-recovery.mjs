import { withoutCredentials } from "./setup-process.mjs";
import { assertRoleChanges, assertTddWriteScopes, isTestPath, validateEvidence } from "./tdd.mjs";
import { assertApplicationRunner, selectTestFiles } from "./verification.mjs";

/**
 * Makes exact GitHub commits available to read in the coordinator checkout.
 * @param {object} options Git runner, checkout, and repository credentials.
 * @param {string[]} remoteCommits Exact GitHub object IDs.
 * @returns {Promise<function(string[], boolean=):Promise<object>>} A credential-free Git command runner.
 */
async function reviewGit({ root, git, repo, token }, remoteCommits) {
  const env = { ...withoutCredentials(), GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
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
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        `https://github.com/${repo}.git`,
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
 * @returns {Promise<string>} The unique merge base.
 */
async function reviewMergeBase(run, base, head) {
  const result = await run(["merge-base", "--all", base, head], true);
  const sha = result.stdout.trim();
  if (result.code !== 0 || !/^[a-f0-9]{40}$/.test(sha))
    throw new Error("Review recovery found ambiguous ancestry against the trusted base");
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
  const result = await run(["diff", "--no-renames", "--name-only", "-z", from, to]);
  return result.stdout.split("\0").filter(Boolean);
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
      "implementer",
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
 * Verifies a descendant of the previously accepted Green revision against the trusted base and Red snapshot.
 * @param {object} options Exact commits, accepted handoff, trusted config, and verification dependencies.
 * @returns {Promise<object>} Refreshed handoff with the original evidence hashes and new Green evidence.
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
}) {
  assertTddWriteScopes(config);
  const runner = config.tdd.runner;
  assertApplicationRunner(runner);
  const run = await reviewGit({ root, git, repo, token }, [base, head]);

  const revisionRange = `${tdd.head}..${head}`;
  const { stdout } = await run(["rev-list", "--first-parent", "--parents", revisionRange]);
  const revisions = stdout
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  if (revisions.at(-1)?.[1] !== tdd.head)
    throw new Error("Review recovery requires the previous Green head in the candidate ancestry");
  for (const [, , ...merged] of revisions) {
    for (const parent of merged) {
      if ((await run(["merge-base", "--is-ancestor", parent, base], true)).code !== 0)
        throw new Error("Review recovery found a merge outside trusted default-branch ancestry");
    }
  }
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
  const snapshotChanges = new Set(await reviewChangedPaths(run, tdd.head, head));
  const acceptedTestPaths = await reviewChangedPaths(run, tdd.baseline, tdd.redHead);
  const previouslyChangedTests = new Set(
    [...previousPaths].filter((path) => isTestPath(path, config)),
  );
  if (
    acceptedTestPaths.some((path) => isTestPath(path, config) && snapshotChanges.has(path)) ||
    [...previouslyChangedTests].some((path) => snapshotChanges.has(path)) ||
    candidatePaths.some((path) => isTestPath(path, config) && !previouslyChangedTests.has(path))
  )
    throw new Error(
      "Acceptance tests changed. Reconcile this candidate with a fresh tester handoff",
    );
  for (const filename of candidatePaths) {
    if (!previousPaths.has(filename) && !/\.(?:md|mdx|rst|adoc|org)$/i.test(filename))
      throw new Error(
        `PR-specific changes introduced an unverified path outside the accepted scope: ${filename}`,
      );
    const role = isTestPath(filename, config) ? "tester" : "implementer";
    try {
      assertRoleChanges([{ filename }], role, config);
    } catch (error) {
      throw new Error(`PR-specific changes are outside the authorized scope: ${error.message}`);
    }
  }

  const testFiles = runner.command.includes("{testFiles}")
    ? await selectTestFiles({ root, baseline: tdd.baseline, redHead: tdd.redHead, config, git })
    : undefined;
  if (tdd.testFiles && JSON.stringify(tdd.testFiles) !== JSON.stringify(testFiles))
    throw new Error("Focused test selection changed since Red. Reconcile the tester handoff");
  const verification = {
    root,
    issue: tdd.issue,
    acceptanceDigest: tdd.acceptanceDigest,
    head,
    baseline: tdd.redHead,
    phase: "green",
    expectedFailures: tdd.expectedFailures,
    runner,
    testFiles,
  };
  const report = await verify(verification);
  const evidence = validateEvidence(report, verification);
  return { ...tdd, head, evidence: [...tdd.evidence, evidence] };
}
