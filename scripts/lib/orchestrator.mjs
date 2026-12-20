import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Ledger } from "./ledger.mjs";
import {
  assertExemptReviewScope,
  CorrectableReviewError,
  preservesReviewComparison,
  verifyReviewCandidate,
} from "./review-recovery.mjs";
import { verifyCommits } from "./verification.mjs";
import { command, withoutCredentials } from "./setup-process.mjs";
import { assertDefaultBranchCurrent, missingGreenMessage } from "./freshness.mjs";
import {
  availableSlots,
  assertAcyclic,
  dependencyComplete,
  issueDigest,
  loopDecision,
  patchDigest,
  projectStoryKey,
  requiredChecks,
  sameLogin,
  validateReview,
  validateTriage,
} from "./policy.mjs";
import {
  DECISION_ACTIONS,
  DEFAULT_MAX_READY,
  DEFAULT_REVIEW_BODY,
  GITHUB_STATES,
  ORCHESTRATOR_COMMANDS,
  REVIEW_STATES,
  REVIEW_VERDICT_STATES,
  ROLES,
  SETUP_DIRECTORIES,
  STATUS_CHECKS,
  TDD_STAGES,
  WRITE_PERMISSIONS,
} from "./constants.mjs";
import { issueBranch, issueDirectory, worktreesDirectory } from "./naming.mjs";

const HTTP_NOT_FOUND = 404;

/**
 * Normalizes GitHub labels to an array of names.
 * @param {{labels: Array.<(string|{name: string})>=}} item Issue or pull request with optional labels.
 * @returns {string[]} Label names.
 */
const labels = (item) =>
  (item.labels || []).map((label) => (typeof label === "string" ? label : label.name));

/**
 * Extracts distinct issue numbers from closing keywords in the pull request body.
 * @param {{body: (string|null)=}} pr GitHub pull request.
 * @returns {number[]} Issue numbers referenced by closing keywords.
 */
const closingIssues = (pr) => [
  ...new Set(
    [
      ...(pr.body || "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#([1-9]\d*)\b/gi),
    ].map((match) => Number(match[1])),
  ),
];

/**
 * Checks whether a value is a full lowercase Git commit SHA.
 * @param {*} head - The value to check.
 * @returns {boolean} Whether the value is a full commit SHA.
 */
const exactHead = (head) => typeof head === "string" && /^[a-f0-9]{40}$/.test(head);

/**
 * Normalizes dependency references for set comparison.
 * @param {string[]} refs - The repository issue references.
 * @returns {string} The serialized set of lowercase references.
 */
const blockerKey = (refs) =>
  JSON.stringify([...new Set(refs.map((ref) => ref.toLowerCase()))].sort());
/**
 * Checks whether a value has the expected owner/repository form.
 * @param {*} name - The value to check.
 * @returns {boolean} Whether the value has the expected form.
 */
const isRepositoryName = (name) =>
  typeof name === "string" && /^[a-z0-9-]+\/(?!\.{1,2}$)[\w.-]+$/i.test(name);

/**
 * Resolves the latest decisive GitHub review per reviewer on the current head.
 * @param {object[]} reviews GitHub pull request reviews.
 * @param {string} head Exact pull request head SHA.
 * @returns {string[]} Effective verdicts, or an empty list for invalid evidence.
 */
function effectiveReviewVerdicts(reviews, head) {
  const decisions = new Map();
  // GitHub lists reviews chronologically, so the last decisive review per reviewer wins.
  for (const review of reviews) {
    if ([REVIEW_STATES.COMMENTED, REVIEW_STATES.PENDING].includes(review?.state)) continue;
    if (
      ![REVIEW_STATES.APPROVED, REVIEW_STATES.CHANGES_REQUESTED, REVIEW_STATES.DISMISSED].includes(
        review?.state,
      ) ||
      !exactHead(review.commit_id)
    )
      return [];
    if (review.commit_id !== head) continue;
    const reviewer = review.user?.id;
    if (!Number.isSafeInteger(reviewer) || reviewer < 1) return [];
    if (review.state === REVIEW_STATES.DISMISSED) decisions.delete(reviewer);
    else decisions.set(reviewer, review.state);
  }
  return [...decisions.values()];
}

/**
 * Identifies a claim that entered Review under an accepted TDD exemption.
 * @param {object} state Issue ledger state.
 * @returns {boolean} Whether the claim has an accepted exemption and no active handoff.
 */
function hasReviewExemption(state) {
  return (
    !state.tdd &&
    !state.fixPR &&
    state.triage?.ready === true &&
    state.triage.tdd?.required === false
  );
}

/**
 * Matches a pull request to the exact trusted repository, branch, and base commit.
 * @param {object} pr Pull request snapshot.
 * @param {{base: string, baseRef: string}} revision Recorded trusted base metadata.
 * @param {string} repo Canonical repository name.
 * @returns {boolean} Whether the target still matches.
 */
function matchesReviewBase(pr, { base, baseRef }, repo) {
  return (
    pr.base?.sha === base && pr.base?.ref === baseRef && sameLogin(pr.base?.repo?.full_name, repo)
  );
}

/**
 * Formats the status written by the writer App for a verified review.
 * @param {object} decision Accepted review-loop decision.
 * @returns {object} Commit status payload.
 */
function reviewStatusBody(decision) {
  return {
    context: STATUS_CHECKS.AGENT_REVIEW,
    state:
      decision.action === DECISION_ACTIONS.HUMAN_MERGE
        ? GITHUB_STATES.SUCCESS
        : decision.action === DECISION_ACTIONS.PAUSE
          ? GITHUB_STATES.ERROR
          : GITHUB_STATES.FAILURE,
    description:
      decision.action === DECISION_ACTIONS.HUMAN_MERGE
        ? "Current revision approved; human merge required"
        : (decision.reason || "Review findings require corrections").slice(0, 140),
  };
}

/**
 * Checks whether a resolved path stays inside the designated root.
 * @param {string} path Resolved path to check.
 * @param {string} directory Designated root directory.
 * @returns {boolean} Whether the path is inside the directory.
 */
function within(path, directory) {
  const fromDirectory = relative(directory, path);
  return (
    !isAbsolute(fromDirectory) && fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`)
  );
}

// An absent leaf is safe only if its existing ancestors have their expected identity.
/**
 * Checks whether the path exists as a directory without hiding filesystem errors.
 * @param {string} path Directory path to inspect.
 * @returns {Promise<boolean>} Whether the path exists as a real directory.
 * @throws {Error} If an existing path or parent is not a real directory.
 */
async function directoryExists(path) {
  const stat = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!stat) {
    await directoryExists(dirname(path));
    return false;
  }
  if (!stat.isDirectory() || (await realpath(path)) !== path)
    throw new Error(`Expected a real directory without symlinked parents at ${path}`);
  return true;
}

/**
 * Parses Git worktree metadata into structured entries.
 * @param {string} output NUL-delimited Git worktree listing.
 * @returns {Array<Object.<string, string>>} Parsed worktree records.
 */
function parseWorktrees(output) {
  return output
    .split("\0\0")
    .filter(Boolean)
    .map((record) =>
      Object.fromEntries(
        record
          .split("\0")
          .map((line) => line.match(/^(\S+)(?: ([\s\S]*))?$/))
          .filter(Boolean)
          .map(([, key, value = ""]) => [key, value]),
      ),
    );
}

// A recovered claim can only accept evidence from its current TDD handoff.
/**
 * Checks whether recorded Green evidence covers the current handoff.
 * @param {object} state - The issue ledger state.
 * @param {string} head - The candidate commit SHA.
 * @returns {boolean} Whether the recorded Green evidence applies.
 */
export function hasCurrentGreen(state, head) {
  const { tdd } = state;
  return (
    tdd?.phase === TDD_STAGES.REVIEW &&
    tdd.head === head &&
    (!state.scopeRecovered || tdd.acceptanceDigest === state.triagedDigest)
  );
}

/**
 * Reads a Git operation metadata file after verifying its identity.
 * @param {string} path - The metadata file path.
 * @returns {Promise<string|null>} The file contents without a trailing newline, or null if absent.
 */
async function readOperationFile(path) {
  const info = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!info) return null;
  if (!info.isFile() || info.size > 1024 * 1024)
    throw new Error(`Unsafe Git operation metadata at ${path}`);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    if (current.dev !== info.dev || current.ino !== info.ino)
      throw new Error(`Git operation metadata changed at ${path}`);
    return (await file.readFile("utf8")).replace(/\r?\n$/, "");
  } finally {
    await file.close();
  }
}

/**
 * Prevents an issue branch from being used by another work item.
 * @param {function(string[], string=):Promise.<string>} git Git command runner.
 * @param {Array<Object.<string, string>>} worktrees Registered worktree records.
 * @param {string} common Git common directory.
 * @param {string} branch Issue branch name.
 * @param {string} [removableWorktree] Worktree path being removed by this operation.
 * @returns {Promise<void>}
 * @throws {Error} If the branch is in use by another checkout or Git operation.
 */
async function checkBranchUse(git, worktrees, common, branch, removableWorktree) {
  const ref = `refs/heads/${branch}`;
  for (const entry of worktrees) {
    if ("bare" in entry) continue;
    const path = entry.worktree;
    /**
     * Builds an error describing which Git operation is using the issue branch.
     * @param {string} operation Git operation detected in the worktree.
     * @returns {Error} Error identifying the branch, operation, and worktree.
     */
    const usage = (operation) =>
      new Error(`Local branch ${branch} is in use by ${operation} in worktree at ${path}`);
    if (entry.branch === ref && path !== removableWorktree) throw usage("a checkout");
    const [root, gitCommon, bisect, apply, merge, ...extra] = (
      await git(
        [
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
          "--git-path",
          "BISECT_START",
          "--git-path",
          "rebase-apply",
          "--git-path",
          "rebase-merge",
        ],
        path,
      )
    )
      .slice(0, -1)
      .split("\n");
    if (
      root !== path ||
      gitCommon !== common ||
      extra.length ||
      ![bisect, apply, merge].every((dir) => dir && isAbsolute(dir) && within(dir, common))
    )
      throw new Error(`Cannot verify Git operation metadata for worktree at ${path}`);
    if (!(await directoryExists(dirname(bisect))))
      throw new Error(`Git administrative directory is missing for worktree at ${path}`);

    const bisectStart = await readOperationFile(bisect);
    if (bisectStart !== null) {
      if (!/^\S+$/.test(bisectStart)) throw new Error(`Ambiguous Git bisect metadata at ${bisect}`);
      if ([branch, ref].includes(bisectStart) || path === removableWorktree)
        throw usage("a bisect");
    }
    for (const dir of [apply, merge]) {
      if (!(await directoryExists(dir))) continue;
      const headName = await readOperationFile(join(dir, "head-name"));
      if (
        ![branch, "detached HEAD"].includes(headName) &&
        !/^refs\/heads\/\S+$/.test(headName ?? "")
      )
        throw new Error(`Ambiguous Git rebase metadata at ${dir}`);
      if ([branch, ref].includes(headName) || path === removableWorktree) throw usage("a rebase");
      if (dir !== merge) continue;
      const updateRefs = await readOperationFile(join(merge, "update-refs"));
      // Git records each ref followed by its old and new object IDs on separate lines.
      const records = updateRefs ? updateRefs.split("\n") : [];
      for (let i = 0; i < records.length; i += 3) {
        if (
          !/^refs\/\S+$/.test(records[i]) ||
          !exactHead(records[i + 1]) ||
          !exactHead(records[i + 2])
        )
          throw new Error(`Ambiguous Git rebase update-refs metadata at ${merge}`);
        if (records[i] === ref) throw usage("a rebase update-refs operation");
      }
    }
  }
}

/**
 * Validates the task-owned scratch directory before cleanup.
 * @param {string} scratch Scratch directory path.
 * @param {{dev: number, ino: number}|null} identity Recorded directory identity.
 * @param {Array<Object.<string, string>>} worktrees Registered worktrees.
 * @param {string[]} currentDirectories Directories occupied by the current process.
 * @returns {Promise<boolean>} Whether the owned scratch directory exists and is safe to remove.
 * @throws {Error} If the directory identity or contents are unsafe.
 */
async function checkScratch(scratch, identity, worktrees, currentDirectories) {
  if (!(await directoryExists(scratch))) return false;
  const { dev, ino } = await lstat(scratch);
  if (dev !== identity?.dev || ino !== identity?.ino)
    throw new Error(`Task scratch directory ${scratch} has no matching ownership record`);
  if (
    currentDirectories.some((directory) => within(directory, scratch)) ||
    worktrees.some((entry) => within(entry.worktree, scratch))
  )
    throw new Error(`Task scratch directory ${scratch} contains a working checkout`);
  const directories = [scratch];
  while (directories.length) {
    const directory = directories.pop();
    const info = await lstat(directory);
    if (!info.isDirectory() || info.dev !== dev || (await realpath(directory)) !== directory)
      throw new Error(`Unexpected directory inside task scratch at ${directory}`);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.name.toLowerCase() === ".git")
        throw new Error(
          `Task scratch directory ${scratch} contains Git checkout metadata at ${path}`,
        );
      if (entry.isDirectory()) directories.push(path);
    }
  }
  return true;
}

// The caller must establish that the claim completed at this merged head and
// that workers have relinquished ownership before invoking local cleanup.
/**
 * Removes task-owned working artifacts after the issue is complete.
 * @param {object} options Completed issue, accepted branch and head, repository, and scratch identity.
 * @returns {Promise<{removed: string[], failures: string[]}>} Cleanup results.
 */
export async function cleanupTaskArtifacts({
  issue,
  branch,
  head,
  cwd = process.cwd(),
  repo,
  scratchIdentity,
}) {
  const result = { removed: [], failures: [] };
  try {
    if (
      !Number.isSafeInteger(issue) ||
      issue < 1 ||
      branch !== issueBranch(issue) ||
      !exactHead(head) ||
      typeof repo !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      [".", ".."].includes(repo.split("/")[1])
    )
      throw new Error("Task cleanup requires a repository, canonical issue branch, and exact head");

    const env = withoutCredentials();
    const localVars = await command("git", ["rev-parse", "--local-env-vars"], { cwd, env });
    for (const name of localVars.stdout.trim().split("\n")) delete env[name];
    /**
     * Runs Git for task cleanup and requires a successful result with no diagnostics.
     * @param {string[]} args Git command arguments.
     * @param {string} [directory=cwd] Working directory for the command.
     * @returns {Promise<string>} Git standard output.
     */
    const git = async (args, directory = cwd) => {
      const { stdout, stderr, code } = await command("git", args, {
        cwd: directory,
        env,
        allowFailure: true,
      });
      if (code !== 0 || stderr.trim())
        throw new Error(`git ${args.join(" ")} failed: ${stderr.trim() || `exit ${code}`}`);
      return stdout;
    };
    const version = (await git(["--version"])).trim();
    const [, major, minor] = /^git version (\d+)\.(\d+)(?:\.|$)/.exec(version) || [];
    if (!(Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 36)))
      throw new Error(
        `Task cleanup requires Git 2.36 or newer on PATH (found ${version}); upgrade Git and retry sync`,
      );
    const common = resolve(
      cwd,
      (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trimEnd(),
    );
    if (!(await directoryExists(common)))
      throw new Error(`Git common directory is missing at ${common}`);
    // Match the placement used by the orchestrator's worktree and worker commands.
    const target = join(dirname(common), "..", worktreesDirectory(repo), issueDirectory(issue));
    const scratch = join(
      common,
      SETUP_DIRECTORIES.SETUP_ROOT,
      SETUP_DIRECTORIES.ISSUE_SCRATCH,
      issueDirectory(issue),
    );
    const ref = `refs/heads/${branch}`;
    /**
     * Lists and parses the worktrees registered with Git.
     * @returns {Promise<Array<Object.<string, string>>>} Git worktree records.
     */
    const listWorktrees = async () =>
      parseWorktrees(await git(["worktree", "list", "--porcelain", "-z"]));
    const worktrees = await listWorktrees();
    const [primary] = worktrees;
    if (!primary?.worktree) throw new Error("Cannot identify the primary worktree");
    const currentDirectories = await Promise.all([realpath(cwd), realpath(process.cwd())]);
    const registered = worktrees.filter(
      (entry) => entry.worktree === target || entry.branch === ref,
    );
    const refOutput = await git([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(symref)",
      ref,
    ]);
    const branchRef = refOutput.split("\n").find((line) => line.startsWith(`${ref} `));
    if (branchRef && branchRef !== `${ref} ${head} `)
      throw new Error(`Local branch ${branch} has diverged or is symbolic; expected ${head}`);
    const targetExists = await directoryExists(target);

    if (registered.length || targetExists) {
      const [entry] = registered;
      if (
        registered.length !== 1 ||
        entry.worktree !== target ||
        entry.branch !== ref ||
        !branchRef ||
        entry.HEAD !== head ||
        !targetExists
      )
        throw new Error(
          `Worktree at ${entry?.worktree || target} does not match the canonical task worktree and accepted head (${target})`,
        );
      if (
        entry === primary ||
        currentDirectories.some((directory) => within(directory, target)) ||
        "locked" in entry ||
        "prunable" in entry
      )
        throw new Error(`Worktree at ${target} is current, primary, locked, or prunable`);
      const identity = await git(
        ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "HEAD"],
        target,
      );
      if (
        !(await lstat(join(target, ".git"))).isFile() ||
        identity !== `${target}\n${common}\n${head}\n` ||
        (await git(["symbolic-ref", "HEAD"], target)).trimEnd() !== ref
      )
        throw new Error(`Worktree at ${target} has foreign or inconsistent Git metadata`);
      const status = await git(
        [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignored=matching",
          "--ignore-submodules=none",
        ],
        target,
      );
      const tracked = await git(["ls-files", "-v", "-z"], target);
      if (status || tracked.split("\0").some((entry) => /^[Sa-z] /.test(entry)))
        throw new Error(
          `Worktree at ${target} is dirty, contains ignored files, or has hidden index entries`,
        );
    }

    if (branchRef)
      await checkBranchUse(git, worktrees, common, branch, targetExists ? target : undefined);

    const scratchExists = await checkScratch(
      scratch,
      scratchIdentity,
      worktrees,
      currentDirectories,
    );
    if (targetExists) {
      await checkBranchUse(git, await listWorktrees(), common, branch, target);
      await git(["worktree", "remove", "--", target]);
      result.removed.push(target);
    }
    if (branchRef || scratchExists)
      await checkBranchUse(git, await listWorktrees(), common, branch);
    if (branchRef) {
      await git(["update-ref", "--no-deref", "-d", ref, head]);
      result.removed.push(branch);
    }

    if (
      scratchExists &&
      (await checkScratch(scratch, scratchIdentity, await listWorktrees(), currentDirectories))
    ) {
      await rm(scratch, { recursive: true });
      result.removed.push(scratch);
    }
  } catch (error) {
    result.failures.push(error.message);
  }
  return result;
}

// The CLI serializes mutations on the designated host. This class never invokes a model
// or dispatches Actions; the signed-in native harness owns agent execution.
export class LocalOrchestrator {
  /**
   * Binds the local orchestrator to its repository, Project, publishing identities, and ledger.
   * @param {object} options Verified APIs, Project, repository, identities, configuration, and local state.
   * @returns {LocalOrchestrator} Initialized local workflow orchestrator.
   */
  constructor({
    api,
    humanApi,
    reviewerApi,
    project,
    repo,
    writerId,
    reviewerId,
    config,
    store,
    refreshReviewControls,
  }) {
    if (!sameLogin(config.controllerRepository, repo) || !sameLogin(project.controller, repo))
      throw new Error("Repository and Project must be bound to this orchestrator");
    if (
      !Number.isSafeInteger(writerId) ||
      writerId < 1 ||
      !Number.isSafeInteger(reviewerId) ||
      reviewerId < 1 ||
      writerId === reviewerId
    )
      throw new Error("Writer and reviewer must have distinct verified bot user IDs");
    Object.assign(this, {
      api,
      humanApi,
      reviewerApi,
      project,
      repo,
      writerId,
      reviewerId,
      config,
      store,
      refreshReviewControls,
    });
    this.ledger = new Ledger(api, repo, writerId);
  }

  /**
   * Loads the requested GitHub issue and its Project state.
   * @param {number} number Issue number.
   * @param {object} [options] Admission options.
   * @returns {Promise<object>} Open, admitted issue.
   * @throws {Error} If the issue is invalid, closed, or not admitted.
   */
  async issue(number, options) {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error("A positive issue number is required");
    const issue = await this.api.request(`repos/${this.repo}/issues/${number}`);
    if (issue.pull_request || issue.state?.toLowerCase() !== GITHUB_STATES.OPEN)
      throw new Error("An open issue is required");
    await this.admit(issue, options);
    return issue;
  }

  /**
   * Stops workflow operations when a controlling issue label is present.
   * @param {object} item GitHub issue or pull request.
   * @param {{reportingHumanAttention: boolean=}} [options] Whether human-attention reporting is permitted.
   * @returns {void}
   * @throws {Error} If a pause or human-resolution label blocks work.
   */
  checkControlLabels(item, { reportingHumanAttention = false } = {}) {
    const names = labels(item);
    if (
      names.includes(this.config.labels.paused) ||
      (!reportingHumanAttention && names.includes(this.config.labels.needsHuman))
    )
      throw new Error("Work is paused or needs human resolution");
  }

  /**
   * Checks whether the contributor is admitted to agent-managed work.
   * @param {object} item GitHub issue or pull request.
   * @param {object} [options] Admission options for control labels.
   * @returns {Promise<void>}
   * @throws {Error} If the contributor is not admitted.
   */
  async admit(item, options) {
    this.checkControlLabels(item, options);
    const names = labels(item);
    if (
      (item.user?.type !== "Bot" &&
        this.config.humanOperators.some((login) => sameLogin(login, item.user?.login))) ||
      item.user?.id === this.writerId ||
      names.includes(this.config.labels.admitted)
    )
      return;
    if (item.user?.login && ["OWNER", "MEMBER", "COLLABORATOR"].includes(item.author_association)) {
      const permission = await this.api.request(
        `repos/${this.repo}/collaborators/${encodeURIComponent(item.user.login)}/permission`,
      );
      if (WRITE_PERMISSIONS.includes(permission.permission)) return;
    }
    throw new Error("An outside submission requires maintainer admission");
  }

  /**
   * Lists the native issues blocking the requested issue.
   * @param {string} repo Repository name in owner/name form.
   * @param {number} number Issue number.
   * @returns {Promise<object[]>} Blocking GitHub issues.
   */
  async blockers(repo, number) {
    return this.api.list(`repos/${repo}/issues/${number}/dependencies/blocked_by`);
  }

  /**
   * Validates the recorded orchestrator state before continuing.
   * @param {object} state Issue ledger state.
   * @returns {void}
   * @throws {Error} If an earlier operation is pending or the issue is paused.
   */
  checkState(state) {
    if (state.pending)
      throw new Error(
        "A legacy hosted operation is still pending; stop its run and reconcile its evidence before local work",
      );
    if (state.paused) throw new Error("Work is paused; reconcile its recorded reason first");
  }

  /**
   * Parses a repository issue reference into its canonical form.
   * @param {object} issue GitHub issue with repository identity.
   * @returns {string} Canonical owner/repository#number reference.
   * @throws {Error} If the issue identity is inaccessible.
   */
  reference(issue) {
    const repo =
      issue.repository?.full_name ||
      issue.repository?.nameWithOwner ||
      issue.repository_url?.split("/repos/")[1];
    if (!repo || !Number.isSafeInteger(issue.number))
      throw new Error("Dependency identity is inaccessible");
    return `${repo}#${issue.number}`;
  }

  /**
   * Publishes the human-attention status for the current work item.
   * @param {object} issue GitHub issue.
   * @param {{blocker: string, action: string}} attention Public blocker and required action.
   * @returns {Promise<void>}
   */
  async publishHumanAttention(issue, attention) {
    const label = this.config.labels.needsHuman;
    if (!labels(issue).includes(label))
      await this.api.request(`repos/${this.repo}/issues/${issue.number}/labels`, {
        method: "POST",
        body: { labels: [label] },
      });
    const { state } = await this.ledger.load(issue.number);
    state.humanAttention = attention;
    await this.ledger.save(issue.number);
  }

  /**
   * Validates triage against native blockers and checks the dependency graph for cycles.
   * @param {object} issue - The current GitHub issue.
   * @param {object} assessment - The submitted triage assessment.
   * @returns {Promise<{humanAttention: object|undefined, triage: object}>} The attention request and validated triage.
   */
  async validateAssessment(issue, assessment) {
    const number = issue.number;
    const { humanAttention, ...triage } = validateTriage(assessment, issue);
    this.checkControlLabels(issue, { reportingHumanAttention: Boolean(humanAttention) });
    const actual = await this.blockers(this.repo, number);
    const refs = actual.map((item) => this.reference(item));
    if (blockerKey(refs) !== blockerKey(triage.blockers))
      throw new Error("Triage blockers must match the native GitHub blocking dependencies");
    if (assessment.ready) {
      const incomplete = actual.filter((item) => !dependencyComplete(item));
      if (incomplete.length)
        throw new Error(
          `Ready requires completed blocking dependencies: ${incomplete.map((item) => this.reference(item)).join(", ")}`,
        );
    }
    const graph = new Map();
    /**
     * Records an issue and its transitive native blockers in the dependency graph.
     * @param {string} repo Repository name in owner/name form.
     * @param {number} id Issue number.
     * @returns {Promise<void>} Resolves once the reachable issues are recorded.
     */
    const visit = async (repo, id) => {
      const key = `${repo.toLowerCase()}#${id}`;
      if (graph.has(key)) return;
      const dependencies =
        key === `${this.repo.toLowerCase()}#${number}` ? actual : await this.blockers(repo, id);
      const next = dependencies.map((item) => this.reference(item).toLowerCase());
      graph.set(key, next);
      for (const ref of next) {
        const [owner, child] = ref.split("#");
        await visit(owner, Number(child));
      }
    };
    await visit(this.repo, number);
    assertAcyclic(graph);
    return { humanAttention, triage };
  }

  /**
   * Records the triage assessment and moves eligible work to Ready or Backlog.
   * @param {number} number - The issue number.
   * @param {object} assessment - The submitted triage assessment.
   * @returns {Promise<{ready: boolean, digest: string}>} The readiness decision and recorded issue digest.
   */
  async ready(number, assessment) {
    const issue = await this.issue(number, { reportingHumanAttention: true });
    const { humanAttention, triage } = await this.validateAssessment(issue, assessment);
    const { state } = await this.ledger.load(number);
    this.checkState(state);
    const existing = this.project.find(this.repo, number);
    if (humanAttention && state.pendingClaim)
      throw new Error(
        "An earlier claim has an uncertain result; reconcile its Project status before retrying",
      );
    if (state.claim) {
      if (!humanAttention)
        throw new Error(
          `An active claim must be reconciled before re-triage; use grait orchestrator rescope --issue ${number} --file JSON for a changed In Progress claim`,
        );
      if (
        !existing ||
        ![this.config.statuses.inProgress, this.config.statuses.review].includes(existing.status)
      )
        throw new Error("Recorded claim and Project status disagree; reconcile before retrying");
      await this.publishHumanAttention(issue, humanAttention);
      return { ready: false, digest: triage.digest };
    }
    if (
      existing &&
      ![this.config.statuses.backlog, this.config.statuses.ready].includes(existing.status)
    )
      throw new Error("Active work must be reconciled before re-triage");
    if (assessment.ready && existing?.status !== this.config.statuses.ready) {
      const readyCount = this.project.items.filter(
        (item) =>
          !item.isArchived &&
          item.content?.__typename !== "PullRequest" &&
          item.status === this.config.statuses.ready,
      ).length;
      const maxReady = this.config.maxReady ?? DEFAULT_MAX_READY;
      if (readyCount >= maxReady)
        throw new Error(`The Ready capacity is exhausted at ${maxReady} stories (maxReady)`);
    }
    state.triagedDigest = issueDigest(issue);
    state.triage = triage;
    if (humanAttention) {
      await this.publishHumanAttention(issue, humanAttention);
    } else {
      delete state.humanAttention;
      await this.ledger.save(number);
    }
    const item = await this.project.add(issue, this.repo);
    await this.project.move(
      item,
      assessment.ready ? this.config.statuses.ready : this.config.statuses.backlog,
    );
    return { ready: assessment.ready, digest: state.triagedDigest };
  }

  /**
   * Updates an existing In Progress claim to the newly accepted scope.
   * @param {number} number - The claimed issue number.
   * @param {object} assessment - The fresh triage assessment.
   * @returns {Promise<object>} The updated claim.
   */
  async rescope(number, assessment) {
    const issue = await this.issue(number);
    const { state } = await this.ledger.load(number);
    this.checkState(state);
    const { claim, tdd } = state;
    if (this.project.find(this.repo, number)?.status !== this.config.statuses.inProgress || !claim)
      throw new Error("Scope recovery requires an existing In Progress claim");
    if (state.pendingClaim || state.pendingReview || state.fixPR || state.completedPR)
      throw new Error("Reconcile earlier claim or PR activity before scope recovery");
    if (
      claim.issue !== number ||
      claim.branch !== issueBranch(number) ||
      claim.digest !== state.triagedDigest ||
      !/^[a-f0-9]{64}$/.test(claim.digest) ||
      state.triage?.ready !== true ||
      state.triage.digest !== claim.digest ||
      !Array.isArray(state.triage.blockers)
    )
      throw new Error(
        "Recorded claim and accepted triage disagree; reconcile before scope recovery",
      );
    if (await this.store?.hasIssueReservation?.(number))
      throw new Error(
        "Wait for the previous worker to release its reservation before scope recovery",
      );

    const { triage } = await this.validateAssessment(issue, assessment);
    if (!triage.ready) throw new Error("Scope recovery requires a ready triage assessment");
    if (
      triage.digest === claim.digest &&
      blockerKey(triage.blockers) === blockerKey(state.triage.blockers)
    )
      throw new Error("Claimed scope is unchanged; keep the current handoff and evidence");

    // Keep a usable test baseline even when the previous tester committed Red.
    const baseline = tdd
      ? tdd.phase === TDD_STAGES.REVIEW
        ? tdd.head
        : tdd.baseline
      : state.scopeRecoveryBaseline;
    if ((tdd || baseline !== undefined) && !exactHead(baseline))
      throw new Error("Reconcile the recorded test baseline before scope recovery");

    const draft = await this.rescopeDraft(number, claim.branch);
    if (this.store) await this.checkRescopeWorktree(claim, [tdd?.head, draft?.head.sha, baseline]);
    if (baseline !== undefined) state.scopeRecoveryBaseline = baseline;
    state.triage = triage;
    state.triagedDigest = triage.digest;
    state.claim = { ...claim, digest: triage.digest };
    state.scopeRecovered = true;
    delete state.humanAttention;
    delete state.tdd;
    await this.ledger.save(number);
    return state.claim;
  }

  /**
   * Checks whether a pull request on the issue branch permits scope recovery.
   * @param {number} number - The claimed issue number.
   * @param {string} branch - The issue branch name.
   * @returns {Promise<object|undefined>} The eligible draft PR if one exists.
   */
  async rescopeDraft(number, branch) {
    const repo = `repos/${this.repo}`;
    const head = encodeURIComponent(`${this.repo.split("/")[0]}:${branch}`);
    const prs = await this.api.list(`${repo}/pulls?state=all&head=${head}`);
    if (!prs.length) return undefined;
    if (prs.length !== 1 || !Number.isSafeInteger(prs[0].number) || prs[0].number < 1)
      throw new Error("Reconcile PRs on the issue branch before scope recovery");
    const pr = await this.api.request(`${repo}/pulls/${prs[0].number}`);
    this.checkControlLabels(pr);
    const links = closingIssues(pr);
    if (
      pr.state !== GITHUB_STATES.OPEN ||
      pr.draft !== true ||
      pr.head?.ref !== branch ||
      !sameLogin(pr.head.repo?.full_name, this.repo) ||
      !sameLogin(pr.base?.repo?.full_name, this.repo) ||
      !exactHead(pr.head.sha) ||
      links.length !== 1 ||
      links[0] !== number
    )
      throw new Error(
        "Scope recovery only accepts an open draft PR for the claim; reconcile the existing PR first",
      );
    const { state } = await this.ledger.load(pr.number);
    this.checkState(state);
    if (
      state.pendingReview ||
      state.reviews?.length ||
      state.history?.length ||
      state.humanAttention
    )
      throw new Error("Reconcile existing PR review activity before scope recovery");
    return pr;
  }

  /**
   * Checks the issue worktree and required commit ancestry before scope recovery.
   * @param {object} claim - The recorded issue claim.
   * @param {Array.<(string|undefined)>} knownCommits - The recorded commits that must remain in history.
   * @returns {Promise<void>} Resolves when the worktree and ancestry checks pass.
   */
  async checkRescopeWorktree(claim, knownCommits) {
    const listed = await command("git", ["worktree", "list", "--porcelain", "-z"]);
    const ref = `refs/heads/${claim.branch}`;
    const worktrees = parseWorktrees(listed.stdout).filter((entry) => entry.branch === ref);
    if (worktrees.length > 1 || worktrees.some((entry) => "prunable" in entry))
      throw new Error("Reconcile the registered issue worktree before scope recovery");
    const [worktree] = worktrees;
    if (worktree) {
      const status = await command("git", ["status", "--porcelain"], {
        cwd: worktree.worktree,
      });
      if (status.stdout.trim())
        throw new Error("Commit or reconcile the previous worker's changes before scope recovery");
    }
    for (const head of new Set(knownCommits)) {
      if (head === undefined) continue;
      if (
        !exactHead(head) ||
        (
          await command("git", ["merge-base", "--is-ancestor", head, ref], {
            allowFailure: true,
          })
        ).code !== 0
      )
        throw new Error(
          "Reconcile the committed issue branch with its accepted head, published head, and test baseline before scope recovery",
        );
    }
  }

  /**
   * Determines whether current review evidence releases a Project story slot.
   * @param {object} item - The Project item in Review.
   * @returns {Promise<boolean>} Whether the review evidence frees the slot.
   */
  async reviewFreesStorySlot(item) {
    const issue = item.content;
    const repository = issue?.repository?.nameWithOwner;
    if (
      issue?.__typename !== "Issue" ||
      !isRepositoryName(repository) ||
      !Number.isSafeInteger(issue.number) ||
      issue.number < 1
    )
      return false;

    const [owner, name] = repository.split("/");
    try {
      const api = sameLogin(repository, this.repo) ? this.api : (this.project.api ?? this.api);
      const data = await api.graphql(
        `query($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) {
            issue(number: $number) {
              closedByPullRequestsReferences(first: 2) {
                totalCount
                nodes { number state isDraft headRefOid repository { nameWithOwner } }
                pageInfo { hasNextPage }
              }
            }
          }
        }`,
        { owner, name, number: issue.number },
      );
      const links = data?.repository?.issue?.closedByPullRequestsReferences;
      if (
        links?.totalCount !== 1 ||
        links.nodes?.length !== 1 ||
        links.pageInfo?.hasNextPage !== false
      )
        return false;
      const pr = links.nodes[0];
      const pullRepository = pr?.repository?.nameWithOwner;
      if (
        pr?.state !== "OPEN" ||
        pr.isDraft !== false ||
        !exactHead(pr.headRefOid) ||
        !isRepositoryName(pullRepository) ||
        !Number.isSafeInteger(pr.number) ||
        pr.number < 1
      )
        return false;
      const pullApi = sameLogin(pullRepository, this.repo)
        ? this.api
        : (this.project.api ?? this.api);
      const path = `repos/${pullRepository}/pulls/${pr.number}`;
      const reviews = await pullApi.list(`${path}/reviews`);
      const verdicts = effectiveReviewVerdicts(reviews, pr.headRefOid);
      if (
        !verdicts.includes(REVIEW_STATES.APPROVED) ||
        verdicts.includes(REVIEW_STATES.CHANGES_REQUESTED)
      )
        return false;
      // Check for a push or state change while reading the paginated review evidence.
      const current = await pullApi.request(path);
      return (
        current?.state === GITHUB_STATES.OPEN &&
        current.draft === false &&
        current.head?.sha === pr.headRefOid
      );
    } catch {
      // Inaccessible or incomplete evidence conservatively keeps this story reserved.
      return false;
    }
  }

  /**
   * Counts the Project story slots currently available for new claims.
   * @param {object} [replacing] Existing story whose slot is being reused.
   * @returns {Promise<number>} Available story slots after Review reservations.
   */
  async availableStorySlots(replacing) {
    const reviewStories = new Map();
    for (const item of this.project.items) {
      if (
        !item.isArchived &&
        item.content?.__typename !== "PullRequest" &&
        item.status === this.config.statuses.review
      )
        reviewStories.set(projectStoryKey(item), item);
    }
    if (replacing) reviewStories.delete(projectStoryKey(replacing));
    const reservations = await Promise.all(
      [...reviewStories.values()].map(async (item) =>
        (await this.reviewFreesStorySlot(item)) ? null : item,
      ),
    );
    return availableSlots(this.project.items, this.config, reservations.filter(Boolean), replacing);
  }

  /**
   * Checks that accepted triage and blockers still permit the issue to be claimed.
   * @param {object} issue - The current GitHub issue.
   * @param {object} state - The issue ledger state.
   * @param {object|undefined} item - The issue’s Project item, if present.
   * @returns {Promise<void>} Resolves when triage and blockers are current and complete.
   */
  async checkClaimTriage(issue, state, item) {
    const number = issue.number;
    let guidance = "";
    if (state.claim && item?.status === this.config.statuses.inProgress)
      guidance = `; stop the previous worker and use grait orchestrator rescope --issue ${number} --file JSON with a fresh ready assessment`;
    if (state.claim && item?.status === this.config.statuses.review)
      guidance = "; reconcile the changed scope through review and triage before continuing";
    if (state.triagedDigest !== issueDigest(issue) || state.triage?.ready !== true)
      throw new Error(`Fresh accepted triage is required before claiming${guidance}`);
    // Completed blockers block nothing, so only incomplete ones count as a dependency change.
    const recorded = new Set(state.triage.blockers.map((reference) => reference.toLowerCase()));
    const incomplete = (await this.blockers(this.repo, number))
      .filter((blocker) => !dependencyComplete(blocker))
      .map((blocker) => this.reference(blocker).toLowerCase());
    if (incomplete.some((reference) => !recorded.has(reference)))
      throw new Error(`Blocking dependencies changed; triage again${guidance}`);
    if (incomplete.length) throw new Error("Blocking dependencies must be completed successfully");
  }

  /**
   * Reserves the issue as In Progress after checking readiness and capacity.
   * @param {number} number - The issue number.
   * @param {{includeIssue: boolean}} [options] Include the verified issue snapshot in the result.
   * @returns {Promise<object>} The recorded claim or the claim and issue snapshot.
   */
  async claim(number, { includeIssue = false } = {}) {
    const issue = await this.issue(number);
    const { state } = await this.ledger.load(number);
    this.checkState(state);
    const item = this.project.find(this.repo, number);
    await this.checkClaimTriage(issue, state, item);
    if (!item) throw new Error("Issue must be in the configured Project");
    if (state.claim) {
      if (![this.config.statuses.inProgress, this.config.statuses.review].includes(item.status))
        throw new Error("Recorded claim and Project status disagree; reconcile before retrying");
      await this.store?.prepareIssueArtifacts?.(number);
      return includeIssue ? { claim: state.claim, issue } : state.claim;
    }
    if (item.status !== this.config.statuses.ready)
      throw new Error("Only Ready issues can be claimed");
    if (!(await this.availableStorySlots()))
      throw new Error("Project story capacity is exhausted (including Review reservations)");
    if (state.pendingClaim)
      throw new Error(
        "An earlier claim has an uncertain result; reconcile its Project status before retrying",
      );
    await this.store?.prepareIssueArtifacts?.(number);
    state.pendingClaim = { id: randomUUID(), digest: state.triagedDigest };
    await this.ledger.save(number);
    await this.project.move(item, this.config.statuses.inProgress);
    state.claim = {
      issue: number,
      branch: issueBranch(number),
      digest: state.triagedDigest,
      at: new Date().toISOString(),
    };
    delete state.pendingClaim;
    await this.ledger.save(number);
    return includeIssue ? { claim: state.claim, issue } : state.claim;
  }

  /**
   * Loads GitHub Actions check results for the pull request.
   * @param {number} number Pull request number.
   * @returns {Promise<object>} Check results bound to the current pull request head.
   */
  async checks(number) {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error("A positive PR number is required");
    const path = `repos/${this.repo}/pulls/${number}`;
    const pr = await this.api.request(path);
    const result = await this.checksForHead(pr.head?.sha);
    const current = await this.api.request(path);
    if (current.head?.sha !== result.head)
      throw new Error("PR head changed during check lookup; rerun for the current head");
    return result;
  }

  /**
   * Loads required checks for the exact pull request head.
   * @param {string} head Exact pull request head SHA.
   * @returns {Promise<object>} Required and observed check status for the head.
   * @throws {Error} If the head is not an exact commit SHA.
   */
  async checksForHead(head) {
    if (!exactHead(head)) throw new Error("Check lookup requires an exact PR head SHA");
    const configured = requiredChecks(this.config);
    const runs = await (this.humanApi ?? this.api).list(
      `repos/${this.repo}/commits/${head}/check-runs?filter=all`,
      "check_runs",
    );
    const latest = new Map();
    for (const run of runs) {
      if (run.head_sha !== head || !Number.isSafeInteger(run.id)) continue;
      const key = JSON.stringify([run.name, run.app?.id]);
      if (!latest.has(key) || run.id > latest.get(key).id) latest.set(key, run);
    }
    /**
     * Builds a check summary and uses a missing status when no run exists.
     * @param {string} name Check name.
     * @param {number|null} appId GitHub App ID associated with the check.
     * @param {{status: string, conclusion: string|null, details_url: string}|undefined} run Latest matching check run, if present.
     * @returns {{name: string, appId: number|null, status: string, conclusion: string|null, detailsUrl: string|null}} Normalized check result.
     */
    const summarize = (name, appId, run) => ({
      name,
      appId,
      status: run?.status ?? "missing",
      conclusion: run?.conclusion ?? null,
      detailsUrl: run?.details_url ?? null,
    });
    const required = configured.map(({ name, appId }) =>
      summarize(name, appId, latest.get(JSON.stringify([name, appId]))),
    );
    return {
      head,
      ready: required.every(
        ({ status, conclusion }) =>
          status === GITHUB_STATES.COMPLETED && conclusion === GITHUB_STATES.SUCCESS,
      ),
      checks: [...latest.values()].map((run) => summarize(run.name, run.app?.id ?? null, run)),
      required,
    };
  }

  /**
   * Requires an open ready PR to match the current claimed issue and exact Green head.
   * @param {object} pr Current pull request.
   * @param {{prNumber: number, issue: number, branch: string, head: string}} context Accepted PR and issue identity.
   * @param {string} source Name of the correction source for errors.
   * @returns {void}
   */
  assertClaimedFixHead(pr, { prNumber, issue, branch, head }, source) {
    const issues = closingIssues(pr);
    this.checkControlLabels(pr);
    if (
      pr.number !== prNumber ||
      pr.state !== GITHUB_STATES.OPEN ||
      pr.draft !== false ||
      pr.head?.sha !== head ||
      pr.head.ref !== branch ||
      !sameLogin(pr.head.repo?.full_name, this.repo) ||
      issues.length !== 1 ||
      issues[0] !== issue
    )
      throw new Error(
        `${source} correction requires the open ready claimed PR at its exact Green head`,
      );
    if (this.project.find(this.repo, issue)?.status !== this.config.statuses.review)
      throw new Error(`${source} correction requires the claimed issue to be in Review`);
  }

  /**
   * Checks that review history permits another correction without rewriting the ledger.
   * @param {object} state Pull request ledger state.
   * @returns {object[]} Accepted review history.
   */
  correctionHistory(state) {
    this.checkState(state);
    if (state.pendingReview)
      throw new Error("An earlier review has an uncertain result; inspect GitHub before resuming");
    if (
      state.reviews &&
      state.history &&
      JSON.stringify(state.reviews) !== JSON.stringify(state.history)
    )
      throw new Error("Conflicting local and legacy review histories require human reconciliation");
    const history = state.reviews || state.history || [];
    if (history.length >= this.config.maxReviewRounds)
      throw new Error("Ten review rounds exhausted");
    const decision = loopDecision(history, this.config);
    if (decision.action === DECISION_ACTIONS.PAUSE) throw new Error(decision.reason);
    return history;
  }

  /**
   * Checks whether GitHub records an effective changes request on the exact Green head.
   * @param {object} pr Current pull request.
   * @param {{prNumber: number, issue: number, branch: string, head: string}} context Accepted PR and issue identity.
   * @param {object} reviewState Pull request ledger state.
   * @returns {Promise<boolean>} Whether a GitHub changes request permits an incremental fix.
   */
  async githubReviewAllowsFix(pr, context, reviewState) {
    const source = "GitHub review";
    this.assertClaimedFixHead(pr, context, source);
    this.correctionHistory(reviewState);
    const path = `repos/${this.repo}/pulls/${context.prNumber}`;
    const reviews = await this.api.list(`${path}/reviews`);
    if (!effectiveReviewVerdicts(reviews, context.head).includes(REVIEW_STATES.CHANGES_REQUESTED))
      return false;
    const current = await this.api.request(path);
    if (current.head?.sha !== context.head)
      throw new Error("PR head changed while reading GitHub reviews; rerun for the current head");
    this.assertClaimedFixHead(current, context, source);
    return true;
  }

  /**
   * Confirms a failed required check, or a Green that review recovery refused on the exact head,
   * permits a tester-first correction.
   * @param {object} pr Current pull request.
   * @param {{prNumber: number, issue: number, branch: string, head: string}} context Accepted PR and issue identity.
   * @param {{refusedGreen: boolean}} [options] Whether review recovery refused Green on the exact head.
   * @returns {Promise<void>}
   * @throws {Error} If the PR, claim, review state, or required check does not authorize correction.
   */
  async authorizeCiFix(pr, context, { refusedGreen = false } = {}) {
    this.assertClaimedFixHead(pr, context, "CI");
    const { prNumber, head } = context;
    const { state } = await this.ledger.load(prNumber);
    const history = this.correctionHistory(state);
    if (
      history.at(-1)?.head === head &&
      loopDecision(history, this.config).action === DECISION_ACTIONS.RETHINK
    )
      throw new Error("Current review requires redesign; use the review-driven correction path");

    if (
      !refusedGreen &&
      !(await this.checksForHead(head)).required.some(
        ({ status, conclusion }) =>
          status === GITHUB_STATES.COMPLETED && conclusion === GITHUB_STATES.FAILURE,
      )
    )
      throw new Error(
        "CI correction requires a completed failed required check on the exact PR head",
      );
    const current = await this.api.request(`repos/${this.repo}/pulls/${prNumber}`);
    this.assertClaimedFixHead(current, context, "CI");
    // The failed head will not be reviewed; the corrected head gets a fresh review reservation.
    if (state.reviewAssignment?.head === head && !state.pendingReview) {
      delete state.reviewAssignment;
      await this.ledger.save(prNumber);
    }
  }

  /**
   * Finds stale Green or review evidence for open ready PRs with a local Review claim.
   * @returns {Promise<Map<number, object>>} Recovery information indexed by issue number.
   */
  async reviewRecoveries() {
    const candidates = this.project.items.filter(
      (item) =>
        !item.isArchived &&
        item.status === this.config.statuses.review &&
        item.content?.__typename === "Issue" &&
        sameLogin(item.content.repository?.nameWithOwner, this.repo),
    );
    const recoveries = new Map();
    if (!candidates.length) return recoveries;
    const pulls = await this.api.list(`repos/${this.repo}/pulls?state=open`);
    for (const { content } of candidates) {
      const issue = content.number;
      const { state } = await this.ledger.load(issue);
      const exempt = hasReviewExemption(state);
      if (!state.claim || (state.tdd?.phase !== TDD_STAGES.REVIEW && !exempt)) continue;
      const matching = pulls.filter(
        (pr) =>
          pr.state === GITHUB_STATES.OPEN &&
          pr.draft === false &&
          exactHead(pr.head?.sha) &&
          pr.head.ref === state.claim.branch &&
          sameLogin(pr.head.repo?.full_name, this.repo) &&
          closingIssues(pr).length === 1 &&
          closingIssues(pr)[0] === issue,
      );
      if (matching.length > 1) {
        recoveries.set(issue, {
          action: "blocked",
          reason: "Multiple open ready PRs match the claim",
        });
        continue;
      }
      if (!matching.length) continue;
      const [pr] = matching;
      const { state: reviewState } = await this.ledger.load(pr.number);
      const head = pr.head.sha;
      const history = reviewState.reviews || reviewState.history || [];
      const greenHead = state.tdd?.head ?? null;
      const stale = greenHead !== null && greenHead !== head;
      const awaitingReview =
        state.reviewRecovery?.head === head || history.some((review) => review.head !== head);
      const pendingStatus = reviewState.pendingReviewStatus?.head === head;
      if (
        !pendingStatus &&
        !stale &&
        (!awaitingReview || history.some((review) => review.head === head))
      )
        continue;
      recoveries.set(issue, {
        pr: pr.number,
        head,
        greenHead,
        reviewedHead: history.at(-1)?.head ?? null,
        action: pendingStatus
          ? "complete-status"
          : reviewState.reviewAssignment
            ? "already-assigned"
            : ORCHESTRATOR_COMMANDS.RESUME_REVIEW,
        ...(reviewState.reviewAssignment && { assignment: reviewState.reviewAssignment }),
      });
    }
    return recoveries;
  }

  /**
   * Refreshes accepted Green evidence and reserves a single independent review on the current PR head.
   * @param {number} number Pull request number.
   * @param {object} [options] Local snapshot checkout and verifier dependencies.
   * @returns {Promise<object>} The assignment, CI wait, or previously recorded result.
   */
  async resumeReview(number, { root = process.cwd(), git = command, verify = verifyCommits } = {}) {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error("Review recovery requires a positive PR number");
    const { default_branch: freshBranch } = await this.api.request(`repos/${this.repo}`);
    await assertDefaultBranchCurrent({
      root,
      repo: this.repo,
      defaultBranch: freshBranch,
      git,
      token: this.api.token,
    });
    const path = `repos/${this.repo}/pulls/${number}`;
    const pr = await this.api.request(path);
    await this.admit(pr);
    const issues = closingIssues(pr);
    if (issues.length !== 1) throw new Error("Review recovery requires exactly one claimed issue");
    const [issue] = issues;
    const { state } = await this.ledger.load(issue);
    this.checkState(state);
    const { claim, tdd } = state;
    const head = pr.head?.sha;
    const branch = issueBranch(issue);
    const claimContext = { prNumber: number, issue, head, branch };
    if (claim?.issue !== issue || claim.branch !== branch || !exactHead(head))
      throw new Error("Review recovery requires the exact claimed issue branch and PR head");
    this.assertClaimedFixHead(pr, claimContext, "Review recovery");
    if (pr.user?.id === this.reviewerId)
      throw new Error("Review recovery requires an independent reviewer");
    const { default_branch: baseRef } = await this.api.request(`repos/${this.repo}`);
    const base = pr.base?.sha;
    const trustedBase = { base, baseRef };
    if (!baseRef || !exactHead(base) || !matchesReviewBase(pr, trustedBase, this.repo))
      throw new Error("Review recovery requires an exact base on the trusted default branch");

    /**
     * Rechecks accepted issue scope and the remote PR before recording evidence or dispatching work.
     * @returns {Promise<void>} Resolves when the exact snapshot and claim still match.
     */
    const recheck = async () => {
      await this.refreshReviewControls?.();
      await this.checkClaimTriage(
        await this.issue(issue),
        state,
        this.project.find(this.repo, issue),
      );
      const current = await this.api.request(path);
      if (current.head?.sha !== head || !matchesReviewBase(current, trustedBase, this.repo))
        throw new Error(
          "The PR head or trusted base changed during review recovery. Retry the current PR",
        );
      this.assertClaimedFixHead(current, claimContext, "Review recovery");
    };
    await this.checkClaimTriage(
      await this.issue(issue),
      state,
      this.project.find(this.repo, issue),
    );
    const { state: reviewState } = await this.ledger.load(number);
    this.checkState(reviewState);
    const recorded = (reviewState.reviews || reviewState.history || []).find(
      (entry) => entry.head === head,
    );
    if (recorded) {
      const pendingStatus = reviewState.pendingReviewStatus;
      if (!pendingStatus || pendingStatus.head !== head)
        return { action: "already-reviewed", pr: number, head, round: recorded.round };
      if (
        pendingStatus.round !== recorded.round ||
        pendingStatus.baseRef !== baseRef ||
        !exactHead(pendingStatus.base) ||
        (pendingStatus.base !== base &&
          !(await preservesReviewComparison({
            root,
            git,
            repo: this.repo,
            token: this.api.token,
            head,
            base,
            reviewedBase: pendingStatus.base,
          })))
      )
        throw new Error(
          "Review status needs reconciliation for the recorded head and trusted base",
        );
      const checks = await this.checksForHead(head);
      await recheck();
      if (!checks.ready)
        return { action: DECISION_ACTIONS.WAIT_CI, pr: number, head, checks: checks.required };
      return this.finishRecoveredReview(number, reviewState, { retry: true, trustedBase });
    }
    const history = this.correctionHistory(reviewState);
    const assignment = reviewState.reviewAssignment;
    if (assignment) {
      return {
        action: "already-assigned",
        pr: number,
        head,
        assignment: assignment.id,
        assignedHead: assignment.head,
        round: assignment.round,
      };
    }
    const exempt = hasReviewExemption(state);
    if (
      !exempt &&
      (!tdd ||
        !hasCurrentGreen(state, tdd.head) ||
        tdd.owner !== null ||
        tdd.issue !== issue ||
        tdd.branch !== branch ||
        tdd.acceptanceDigest !== state.triagedDigest ||
        state.fixPR ||
        ![tdd.head, tdd.baseline, tdd.redHead].every(exactHead) ||
        !tdd.evidence?.length ||
        !tdd.expectedFailures?.length)
    )
      throw new Error(
        "Review recovery requires a completed Green handoff with accepted Red evidence",
      );

    if (exempt)
      await assertExemptReviewScope({
        root,
        git,
        repo: this.repo,
        token: this.api.token,
        config: this.config,
        head,
        base,
      });
    const previousRecovery = state.reviewRecovery;
    if (
      !exempt &&
      (tdd.head !== head || (previousRecovery?.head === head && previousRecovery.base !== base))
    ) {
      const previousHead = tdd.head !== head ? tdd.head : previousRecovery.previousHead;
      if (!exactHead(previousHead) || previousHead === head)
        throw new Error(
          "Review recovery cannot establish the previous Green head for the changed base",
        );
      let refreshed;
      try {
        refreshed = await verifyReviewCandidate({
          root,
          git,
          verify,
          repo: this.repo,
          token: this.api.token,
          config: this.config,
          head,
          base,
          tdd: { ...tdd, head: previousHead },
          pr: number,
        });
      } catch (error) {
        // The refused head can start a tester-first correction cycle without its own Green.
        if (error instanceof CorrectableReviewError) {
          state.refusedGreen = { head, previousHead };
          await this.ledger.save(issue);
        }
        throw error;
      }
      await recheck();
      state.tdd = refreshed;
      state.reviewRecovery = { head, previousHead, base };
      delete state.refusedGreen;
      await this.ledger.save(issue);
    }

    const checks = await this.checksForHead(head);
    await recheck();
    if (!checks.ready)
      return { action: DECISION_ACTIONS.WAIT_CI, pr: number, head, checks: checks.required };
    const round = history.length + 1;
    const id = randomUUID();
    reviewState.reviewAssignment = { id, head, round, ...trustedBase };
    delete reviewState.pendingReviewStatus;
    await this.ledger.save(number);
    let latestChecks;
    try {
      latestChecks = await this.checksForHead(head);
      await recheck();
    } catch (error) {
      await this.releaseReview(number, id);
      throw error;
    }
    if (!latestChecks.ready) {
      await this.releaseReview(number, id);
      return { action: DECISION_ACTIONS.WAIT_CI, pr: number, head, checks: latestChecks.required };
    }
    return { action: DECISION_ACTIONS.REVIEW, pr: number, issue, head, round, assignment: id };
  }

  /**
   * Releases the reservation after the harness confirms the exact reviewer is stopped or never launched.
   * @param {number} number Pull request number.
   * @param {string} assignment Exact reservation ID.
   * @returns {Promise<object>} The released reservation.
   */
  async releaseReview(number, assignment) {
    if (!Number.isSafeInteger(number) || number < 1 || typeof assignment !== "string")
      throw new Error("Release requires a positive PR number and its exact review assignment");
    const { state } = await this.ledger.load(number);
    if (state.pendingReview)
      throw new Error(
        "An earlier review has an uncertain result. Inspect GitHub before releasing it",
      );
    if (state.reviewAssignment?.id !== assignment)
      throw new Error("Review release must match the recorded assignment");
    const { head } = state.reviewAssignment;
    delete state.reviewAssignment;
    await this.ledger.save(number);
    return { action: "released", pr: number, head, assignment };
  }

  /**
   * Completes the status for a recorded formal review without publishing another GitHub review.
   * @param {number} number Pull request number.
   * @param {object} state Pull request ledger state containing the pending status.
   * @param {{retry: boolean=, trustedBase: object=}} [options] Retry and equivalent verified comparison.
   * @returns {Promise<object>} Recorded decision or a changed-head result.
   */
  async finishRecoveredReview(
    number,
    state,
    { retry = false, trustedBase = state.pendingReviewStatus } = {},
  ) {
    const { head, decision } = state.pendingReviewStatus;
    const body = reviewStatusBody(decision);
    const statuses = retry
      ? await this.api.list(`repos/${this.repo}/commits/${head}/statuses`)
      : [];
    const existing = statuses.find(
      (status) => status.context === body.context && status.creator?.id === this.writerId,
    );
    const pr = await this.api.request(`repos/${this.repo}/pulls/${number}`);
    if (
      pr.head?.sha !== head ||
      !matchesReviewBase(pr, trustedBase, this.repo) ||
      pr.state !== GITHUB_STATES.OPEN ||
      pr.draft
    )
      return { action: "head-changed", head: pr.head?.sha, reviewedHead: head };
    this.checkControlLabels(pr);
    if (existing?.state !== body.state || existing?.description !== body.description)
      await this.api.request(`repos/${this.repo}/statuses/${head}`, { method: "POST", body });
    delete state.pendingReviewStatus;
    await this.ledger.save(number);
    return decision;
  }

  /**
   * Publishes the formal review decision and inline findings.
   * @param {number} number Pull request number.
   * @param {object} data Exact-head review verdict, metadata, and findings.
   * @param {object} [options] Checkout and Git runner used for stale-Green guidance.
   * @returns {Promise<object>} Recorded review-loop decision.
   * @throws {Error} If the pull request, review payload, or required evidence is invalid.
   */
  async review(number, data, { root = process.cwd(), git = command } = {}) {
    if (!Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40}$/.test(data.head))
      throw new Error("Review requires a positive PR number and exact head SHA");
    const path = `repos/${this.repo}/pulls/${number}`;
    const pr = await this.api.request(path);
    await this.admit(pr);
    if (
      pr.state !== GITHUB_STATES.OPEN ||
      pr.draft ||
      pr.head?.sha !== data.head ||
      data.pr !== number ||
      pr.user?.id === this.reviewerId
    )
      throw new Error(
        "Review requires an open ready PR at the exact requested head and an independent reviewer",
      );
    const { state } = await this.ledger.load(number);
    this.checkState(state);
    const assignment = state.reviewAssignment;
    if (
      (assignment &&
        (data.assignment !== assignment.id ||
          data.head !== assignment.head ||
          data.round !== assignment.round ||
          !matchesReviewBase(pr, assignment, this.repo))) ||
      (!assignment && data.assignment !== undefined)
    )
      throw new Error("Review requires the current recovery assignment and its exact PR revision");
    if (
      state.reviews &&
      state.history &&
      JSON.stringify(state.reviews) !== JSON.stringify(state.history)
    )
      throw new Error("Conflicting local and legacy review histories require human reconciliation");
    const history = state.reviews || state.history || [];
    if (history.length >= this.config.maxReviewRounds)
      throw new Error("Ten review rounds exhausted");
    if (history.some((entry) => entry.head === data.head))
      throw new Error("This PR head was already reviewed");
    if (data.round !== history.length + 1)
      throw new Error("Review round does not match the recorded history");
    validateReview(
      data,
      {
        commit_id: data.head,
        state: REVIEW_VERDICT_STATES[data.verdict],
      },
      { number, head: data.head, round: data.round },
    );
    if (state.pendingReview)
      throw new Error("An earlier review has an uncertain result; inspect GitHub before resuming");
    if (!this.reviewerApi) throw new Error("Reviewer publishing identity is required");
    const comments = data.comments || [];
    if (
      !Array.isArray(comments) ||
      comments.length > 100 ||
      comments.some(
        (comment) =>
          !comment.path ||
          !Number.isInteger(comment.line) ||
          comment.line < 1 ||
          !["LEFT", "RIGHT"].includes(comment.side) ||
          typeof comment.body !== "string",
      )
    )
      throw new Error("Inline findings require a path, diff line, side, and body");
    const files = await this.api.list(`repos/${this.repo}/pulls/${number}/files`);
    if (Number.isInteger(pr.changed_files) && files.length !== pr.changed_files)
      throw new Error("PR diff is incomplete; cannot safely review this revision");
    const issues = closingIssues(pr);
    const [issueNumber] = issues;
    let linkedIssue;
    let issueState;
    if (assignment && issues.length !== 1)
      throw new Error("Review recovery requires exactly one claimed issue");
    if (issueNumber) {
      linkedIssue = await this.api.request(`repos/${this.repo}/issues/${issueNumber}`);
      this.checkControlLabels(linkedIssue);
      ({ state: issueState } = await this.ledger.load(issueNumber));
      this.checkState(issueState);
      if (issueState.reviewRecovery?.head === data.head && !assignment)
        throw new Error(
          "Resume the recovered review to reserve a current assignment before publication",
        );
      if (assignment) {
        if (
          issueState.claim?.issue !== issueNumber ||
          issueState.claim?.branch !== issueBranch(issueNumber)
        )
          throw new Error("Review recovery requires the accepted claim");
        this.assertClaimedFixHead(
          pr,
          {
            prNumber: number,
            issue: issueNumber,
            branch: issueState.claim.branch,
            head: data.head,
          },
          "Review recovery",
        );
      }
      if (issueState.claim && issueState.triage)
        await this.checkClaimTriage(
          linkedIssue,
          issueState,
          this.project.find(this.repo, issueNumber),
        );
      if (
        (issueState.tdd ||
          (issueState.scopeRecovered && issueState.triage?.tdd?.required !== false)) &&
        !hasCurrentGreen(issueState, pr.head.sha)
      )
        throw new Error(
          `Current-head Green evidence is required before review. ${await missingGreenMessage({
            root,
            git,
            pr: number,
            recordedHead: issueState.tdd?.head,
            phase: issueState.tdd?.phase,
            head: pr.head.sha,
          })}`,
        );
    }
    if (comments.some((comment) => !files.some((file) => file.filename === comment.path)))
      throw new Error("Inline finding is outside the PR diff");
    const metadata = { ...data };
    delete metadata.comments;
    delete metadata.body;
    delete metadata.assignment;
    const body = `${data.body || DEFAULT_REVIEW_BODY}\n\n\`\`\`workflow-review\n${JSON.stringify(metadata)}\n\`\`\``;
    if (Buffer.byteLength(body) > 50000) throw new Error("Review report is too large");
    if (!assignment) {
      const { default_branch: defaultBranch } = await this.api.request(`repos/${this.repo}`);
      await assertDefaultBranchCurrent({
        root,
        repo: this.repo,
        defaultBranch,
        git,
        token: this.api.token,
      });
    }
    if (requiredChecks(this.config).length) {
      const checks = await this.checksForHead(data.head);
      if (!checks.ready)
        throw new Error(
          `Required CI checks must complete successfully for this PR head; run grait github checks --pr ${number}`,
        );
      const current = await this.api.request(path);
      if (current.head?.sha !== data.head || current.state !== GITHUB_STATES.OPEN || current.draft)
        throw new Error("PR changed while checking required CI; reevaluate the current PR head");
    }
    state.pendingReview = { head: data.head, round: data.round };
    await this.ledger.save(number);
    if (assignment) {
      try {
        await this.refreshReviewControls?.();
        await this.checkClaimTriage(
          await this.issue(issueNumber),
          issueState,
          this.project.find(this.repo, issueNumber),
        );
        if (requiredChecks(this.config).length && !(await this.checksForHead(data.head)).ready)
          throw new Error("Required CI checks changed before review publication");
        const current = await this.api.request(path);
        if (current.head?.sha !== data.head || !matchesReviewBase(current, assignment, this.repo))
          throw new Error("The PR head or trusted base changed before review publication");
        this.assertClaimedFixHead(
          current,
          {
            prNumber: number,
            issue: issueNumber,
            branch: issueState.claim.branch,
            head: data.head,
          },
          "Review recovery",
        );
      } catch (error) {
        delete state.pendingReview;
        await this.ledger.save(number);
        throw error;
      }
    }
    const published = await this.reviewerApi.request(`${path}/reviews`, {
      method: "POST",
      body: { commit_id: data.head, event: data.verdict, body, comments },
    });
    if (published.user?.id !== this.reviewerId)
      throw new Error("Review was not published by the configured reviewer");
    validateReview(data, published, { number, head: data.head, round: data.round });
    history.push({
      ...metadata,
      patch: patchDigest(files),
      fixAttempts: state.fixAttempts || history.at(-1)?.fixAttempts || 0,
    });
    state.reviews = history;
    if (state.history) state.history = history;
    delete state.pendingReview;
    if (assignment) delete state.reviewAssignment;
    const decision = loopDecision(history, this.config);
    if (decision.action === DECISION_ACTIONS.PAUSE) {
      state.paused = true;
      state.reason = decision.reason;
    }
    if (assignment)
      state.pendingReviewStatus = {
        head: data.head,
        base: assignment.base,
        baseRef: assignment.baseRef,
        round: data.round,
        decision,
      };
    await this.ledger.save(number);
    if (assignment) {
      const result = await this.finishRecoveredReview(number, state);
      if (result !== decision) return result;
    } else {
      await this.api.request(`repos/${this.repo}/statuses/${data.head}`, {
        method: "POST",
        body: reviewStatusBody(decision),
      });
    }
    if (
      data.conflicts &&
      issues.length === 1 &&
      linkedIssue &&
      !linkedIssue.pull_request &&
      linkedIssue.state !== GITHUB_STATES.CLOSED
    ) {
      await this.publishHumanAttention(linkedIssue, {
        blocker: decision.reason,
        action: `Reconcile the conflicting reviewer instructions on PR #${number} and verify the review ledger before resuming.`,
      });
    }
    return decision;
  }

  /**
   * Loads an inline review comment and requires it to belong to the pull request.
   * @param {number} number Pull request number.
   * @param {number} id REST ID of the review comment.
   * @returns {Promise<object>} The review comment.
   * @throws {Error} If the comment does not exist or belongs to another pull request.
   */
  async reviewComment(number, id) {
    const comment = await this.api
      .request(`repos/${this.repo}/pulls/comments/${id}`)
      .catch((error) => {
        if (error.status !== HTTP_NOT_FOUND) throw error;
        throw new Error(`Review comment ${id} does not exist in ${this.repo}`);
      });
    const owner = comment.pull_request_url?.match(/\/pulls\/(\d+)$/);
    if (Number(owner?.[1]) !== number)
      throw new Error(`Review comment ${id} belongs to another PR, not PR #${number}`);
    return comment;
  }

  /**
   * Posts a reply in an inline review thread of a claimed pull request. The reply is the only write.
   * @param {{pr: number, comment: number, body: string}} request PR number, ID of any comment in the thread, and reply text.
   * @param {{reviewer: boolean=}} [options] Publish as the reviewer App instead of the writer App.
   * @returns {Promise<{id: number, url: string, author: string}>} The reply GitHub recorded.
   * @throws {Error} If the PR, claim, pause state, or comment does not permit a reply.
   */
  async reply({ pr: number, comment, body }, { reviewer = false } = {}) {
    const publisher = reviewer ? this.reviewerApi : this.api;
    if (!publisher) throw new Error("Reviewer publishing identity is required");
    const pr = await this.api.request(`repos/${this.repo}/pulls/${number}`);
    await this.admit(pr);
    if (pr.state !== GITHUB_STATES.OPEN) throw new Error(`PR #${number} is not open`);
    const issues = closingIssues(pr);
    if (issues.length !== 1)
      throw new Error(`PR #${number} must have exactly one closing issue with a recorded claim`);
    const [issue] = issues;
    this.checkState((await this.ledger.load(number)).state);
    // Checked first because claim() reserves unclaimed Ready work.
    if (!(await this.ledger.load(issue)).state.claim)
      throw new Error(`Issue #${issue} has no recorded claim`);
    const claim = await this.claim(issue);
    if (pr.head?.ref !== claim.branch || !sameLogin(pr.head.repo?.full_name, this.repo))
      throw new Error(
        `PR #${number} head must be the claimed branch ${claim.branch} in repository ${this.repo}`,
      );
    let root = await this.reviewComment(number, comment);
    if (root.in_reply_to_id) root = await this.reviewComment(number, root.in_reply_to_id);
    const published = await publisher.request(
      `repos/${this.repo}/pulls/${number}/comments/${root.id}/replies`,
      { method: "POST", body: { body } },
    );
    if (published.user?.id !== (reviewer ? this.reviewerId : this.writerId))
      throw new Error(
        `Reply ${published.id} (${published.html_url}) was posted, but its recorded author ${published.user?.login} is not the expected ${reviewer ? ROLES.REVIEWER : ROLES.WRITER} App bot user`,
      );
    return { id: published.id, url: published.html_url, author: published.user.login };
  }

  /**
   * Synchronizes the issue Project status with the linked pull request.
   * @param {number} number Pull request number.
   * @returns {Promise<object>} Updated issue status or triage action.
   */
  async sync(number) {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error("A positive PR number is required");
    const pr = await this.api.request(`repos/${this.repo}/pulls/${number}`);
    const issues = closingIssues(pr);
    if (issues.length !== 1)
      throw new Error("PR must close exactly one issue in this repository, using Closes #N");
    const issueNumber = issues[0];
    const { state } = await this.ledger.load(issueNumber);
    if (!state.claim) throw new Error("Linked issue has no accepted claim");
    const item = this.project.find(this.repo, issueNumber);
    if (!item) throw new Error("Claimed issue is missing from the Project");
    if (pr.merged === true) {
      const { claim } = state;
      if (
        claim.issue !== issueNumber ||
        claim.branch !== issueBranch(issueNumber) ||
        (pr.number !== undefined && pr.number !== number) ||
        pr.head?.ref !== claim.branch ||
        !sameLogin(pr.head?.repo?.full_name, this.repo) ||
        !exactHead(pr.head?.sha)
      )
        throw new Error(
          `Merged PR #${number} does not match the repository and claim for issue #${issueNumber}`,
        );
      const repository = await this.api.request(`repos/${this.repo}`);
      if (
        !sameLogin(pr.base?.repo?.full_name, this.repo) ||
        typeof repository?.default_branch !== "string" ||
        !repository.default_branch ||
        pr.base.ref !== repository.default_branch
      )
        throw new Error(
          `Merged PR #${number} must target the default branch of ${this.repo} before issue #${issueNumber} can be marked Done`,
        );
      const [owner, name] = this.repo.split("/");
      const links = (
        await this.api.graphql(
          `query($owner: String!, $name: String!, $number: Int!) {
            repository(owner: $owner, name: $name) {
              pullRequest(number: $number) {
                closingIssuesReferences(first: 2) {
                  nodes { number repository { nameWithOwner } }
                  pageInfo { hasNextPage }
                }
              }
            }
          }`,
          { owner, name, number },
        )
      )?.repository?.pullRequest?.closingIssuesReferences;
      if (
        links?.pageInfo?.hasNextPage !== false ||
        !Array.isArray(links.nodes) ||
        links.nodes.length !== 1 ||
        links.nodes[0]?.number !== issueNumber ||
        !sameLogin(links.nodes[0].repository?.nameWithOwner, this.repo)
      )
        throw new Error(
          `Merged PR #${number} must have exactly one GitHub-recognized closing reference to ${this.repo}#${issueNumber} before marking Done`,
        );
      await this.project.move(item, this.config.statuses.done);
      state.completedPR = number;
      await this.ledger.save(issueNumber);
      const cleanup = await this.cleanupCompletedIssue(issueNumber, item, pr, state);
      return { issue: issueNumber, status: item.status, cleanup };
    } else if (pr.state === GITHUB_STATES.CLOSED) {
      return { action: "needs-triage", issue: issueNumber };
    } else {
      await this.admit(pr);
      const issue = await this.issue(issueNumber);
      this.checkState(state);
      if (state.triage) await this.checkClaimTriage(issue, state, item);
      if (
        !pr.draft &&
        (state.tdd || (state.scopeRecovered && state.triage?.tdd?.required !== false)) &&
        !hasCurrentGreen(state, pr.head.sha)
      )
        throw new Error("Current-head Green evidence is required before Review");
      if (
        pr.draft &&
        item.status !== this.config.statuses.inProgress &&
        !(await this.availableStorySlots(item))
      )
        throw new Error("Draft work is waiting for In Progress capacity");
      await this.project.move(
        item,
        pr.draft ? this.config.statuses.inProgress : this.config.statuses.review,
      );
    }
    return { issue: issueNumber, status: item.status };
  }

  /**
   * Cleans task artifacts after the linked issue is complete.
   * @param {number} issue Completed issue number.
   * @param {object} item Associated Project item.
   * @param {object} pr Merged pull request.
   * @param {object} state Issue ledger state.
   * @returns {Promise<{removed: string[], failures: string[]}>} Cleanup results or blocking reasons.
   */
  async cleanupCompletedIssue(issue, item, pr, state) {
    const { claim, tdd } = state;
    const head = pr.head.sha;
    /**
     * Returns a cleanup result containing a single blocking reason.
     * @param {string} reason Reason cleanup cannot proceed.
     * @returns {{removed: string[], failures: string[]}} Cleanup result with the failure and no removed paths.
     */
    const blocked = (reason) => ({ removed: [], failures: [reason] });
    if (item.status !== this.config.statuses.done)
      return blocked(`Project issue #${issue} must be Done before task cleanup`);
    if (tdd?.owner || state.pending || state.pendingClaim || state.pendingReview || state.fixPR)
      return blocked(`Issue #${issue} has an active role owner or unfinished operation`);
    if (
      tdd &&
      (tdd.issue !== issue ||
        tdd.branch !== claim.branch ||
        !claim.digest ||
        tdd.acceptanceDigest !== claim.digest ||
        tdd.phase !== TDD_STAGES.REVIEW ||
        tdd.head !== head)
    )
      return blocked(`Merged PR does not match the accepted head for issue #${issue}`);
    let cleanup;
    try {
      if (await this.store?.hasIssueReservation?.(issue))
        return blocked(
          `Issue #${issue} has a worker reservation; wait for the worker to exit or reconcile the reservation before retrying`,
        );
      cleanup = await cleanupTaskArtifacts({
        issue,
        branch: claim.branch,
        head,
        repo: this.repo,
        scratchIdentity: await this.store?.issueScratchIdentity?.(issue),
      });
      if (!cleanup.failures.length) {
        await this.store?.clearIssueScratchIdentity?.(issue);
        const reservation = await this.store?.clearEmptyIssueReservation?.(issue);
        if (reservation) cleanup.removed.push(reservation);
      }
      return cleanup;
    } catch (error) {
      if (!cleanup) return blocked(error.message);
      cleanup.failures.push(error.message);
      return cleanup;
    }
  }
}
