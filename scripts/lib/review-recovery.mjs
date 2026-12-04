import { withoutCredentials } from "./setup-process.mjs";
import { assertRoleChanges, assertTddWriteScopes, isTestPath, validateEvidence } from "./tdd.mjs";
import { assertApplicationRunner, selectTestFiles } from "./verification.mjs";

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
  const env = { ...withoutCredentials(), GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
  /**
   * Reads objects without credentials and ignores local replacement refs.
   * @param {string[]} args Git command arguments.
   * @param {boolean} [allowFailure=false] Whether nonzero status is expected by the caller.
   * @returns {Promise<object>} Git command result.
   */
  const run = (args, allowFailure = false) => git("git", args, { cwd: root, env, allowFailure });
  const remoteCommits = [base, head];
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

  /**
   * Finds the unique shared ancestor of a candidate and the default branch.
   * @param {string} candidate Exact candidate SHA.
   * @returns {Promise<string>} The unique merge base.
   */
  const mergeBase = async (candidate) => {
    const result = await run(["merge-base", "--all", base, candidate], true);
    const sha = result.stdout.trim();
    if (result.code !== 0 || !/^[a-f0-9]{40}$/.test(sha))
      throw new Error("Review recovery found ambiguous ancestry against the trusted base");
    return sha;
  };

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

  /**
   * Lists paths changed between exact snapshots without rename detection.
   * @param {string} from Starting commit SHA.
   * @param {string} to Ending commit SHA.
   * @returns {Promise<string[]>} Repository-relative paths on both sides of any rename.
   */
  const changedPaths = async (from, to) => {
    const result = await run(["diff", "--no-renames", "--name-only", "-z", from, to]);
    return result.stdout.split("\0").filter(Boolean);
  };
  const previousPaths = new Set(await changedPaths(await mergeBase(tdd.head), tdd.head));
  const candidatePaths = await changedPaths(await mergeBase(head), head);
  const snapshotChanges = new Set(await changedPaths(tdd.head, head));
  const acceptedTestPaths = await changedPaths(tdd.baseline, tdd.redHead);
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
