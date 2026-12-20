import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { issueDigest } from "../../scripts/lib/policy.mjs";
import { command } from "../../scripts/lib/setup-process.mjs";
import {
  createHandoff,
  handoffToImplementer,
  completeImplementation,
} from "../../scripts/lib/tdd.mjs";
import { verifyCommits } from "../../scripts/lib/verification.mjs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const sourceRoot =
  process.env.GRAIT_TEST_SOURCE_ROOT || fileURLToPath(new URL("../..", import.meta.url));

const orchestratorModule = await import(
  pathToFileURL(resolve(sourceRoot, "scripts/lib/orchestrator.mjs"))
);

export const { LocalOrchestrator, cleanupTaskArtifacts } = orchestratorModule;

const baseConfig = JSON.parse(await readFile(resolve(sourceRoot, "workflow.config.json"), "utf8"));

export const repo = "acme/service";

export const head = "a".repeat(40);

export const nativeBlockerNumber = 2;

/** Answers default-branch lookups with one matching revision and delegates other Git reads. */
async function currentDefaultBranchGit(program, args, options) {
  if (args.includes("fetch")) return { stdout: "", stderr: "", code: 0 };
  if (args.includes("rev-parse") && args.some((arg) => /FETCH_HEAD|refs\/heads\//.test(arg)))
    return { stdout: `${"c".repeat(40)}\n`, stderr: "", code: 0 };
  return command(program, args, options);
}

export function createOrchestratorFixture({
  store,
  ci,
  defaultBranch = "main",
  closingIssueNodes = [{ number: 1, repository: { nameWithOwner: repo } }],
} = {}) {
  const config = {
    ...baseConfig,
    controllerRepository: repo,
    humanOperators: ["operator"],
    labels: { ...baseConfig.labels },
  };
  delete config.ci;
  if (ci) config.ci = ci;
  const issue = {
    number: 1,
    node_id: "issue-node",
    title: "Ship the accepted outcome",
    body: "Acceptance criteria",
    state: "open",
    user: { login: "operator" },
    labels: [],
  };
  const pull = {
    number: 7,
    title: "feat: deliver outcome",
    body: "Closes #1",
    user: { login: "writer[bot]", id: 10101, type: "Bot" },
    head: { ref: "agent/issue-1", sha: head, repo: { full_name: repo } },
    base: { ref: defaultBranch, repo: { full_name: repo } },
    state: "open",
    merged: false,
    draft: false,
  };
  const issues = new Map([[1, issue]]);
  const comments = new Map();
  const blockers = new Map([[1, []]]);
  const requests = [];
  const openClaimPulls = [];
  const publishedReviews = [];
  const linkedReviewPulls = new Map();
  const reviewPulls = new Map();
  const checkRuns = new Map();
  const moves = [];
  let commentId = 100;
  const item = {
    id: "item-1",
    status: config.statuses.backlog,
    content: { __typename: "Issue", number: 1, repository: { nameWithOwner: repo } },
  };
  const project = {
    controller: repo,
    items: [item],
    find(repository, number) {
      return this.items.find(
        (entry) =>
          entry.content?.repository?.nameWithOwner === repository &&
          entry.content.number === number,
      );
    },
    async add(value, repository) {
      const found = this.find(repository, value.number);
      if (found) return found;
      const added = {
        id: `item-${value.number}`,
        status: config.statuses.backlog,
        content: { ...value, __typename: "Issue", repository: { nameWithOwner: repository } },
      };
      this.items.push(added);
      return added;
    },
    async move(entry, status) {
      moves.push({ number: entry.content?.number, status });
      entry.status = status;
    },
  };
  const api = {
    async graphql(query, { owner, name, number } = {}) {
      if (/\bclosedByPullRequestsReferences\b/.test(query)) {
        const nodes = linkedReviewPulls.get(`${owner}/${name}#${number}`) || [];
        return {
          repository: {
            issue: {
              closedByPullRequestsReferences: {
                totalCount: nodes.length,
                nodes: nodes.slice(0, 2),
                pageInfo: { hasNextPage: nodes.length > 2 },
              },
            },
          },
        };
      }
      if (!/\bclosingIssuesReferences\b/.test(query))
        throw new Error("Unsupported local GraphQL query");
      return {
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: closingIssueNodes,
              pageInfo: { hasNextPage: false },
            },
          },
        },
      };
    },
    async request(path, options = {}) {
      requests.push({ path, ...options });
      const method = options.method || "GET";
      const issueMatch = path.match(/^repos\/acme\/service\/issues\/(\d+)$/);
      if (method === "GET" && issueMatch) return issues.get(Number(issueMatch[1]));
      if (method === "GET" && path === `repos/${repo}/pulls/7`) return pull;
      if (method === "GET" && reviewPulls.has(path)) return reviewPulls.get(path).pull;
      if (method === "GET" && path === `repos/${repo}`)
        return { full_name: repo, default_branch: defaultBranch };
      if (path.endsWith("/permission"))
        return { permission: path.includes("outsider") ? "read" : "write" };
      if (method === "POST" && /\/issues\/\d+\/comments$/.test(path)) {
        const number = Number(path.match(/\/issues\/(\d+)\/comments$/)[1]);
        const comment = {
          id: commentId++,
          user: { login: "writer[bot]", id: 10101, type: "Bot" },
          body: options.body.body,
        };
        comments.set(number, [...(comments.get(number) || []), comment]);
        return comment;
      }
      if (method === "PATCH" && /\/issues\/comments\/\d+$/.test(path)) {
        const id = Number(path.split("/").at(-1));
        for (const values of comments.values()) {
          const comment = values.find((value) => value.id === id);
          if (comment) {
            comment.body = options.body.body;
            return comment;
          }
        }
      }
      if (method === "POST" && /\/statuses\//.test(path)) return { state: options.body.state };
      const labelsMatch = path.match(/\/issues\/(\d+)\/labels$/);
      if (method === "POST" && labelsMatch) {
        const labeledIssue = issues.get(Number(labelsMatch[1]));
        for (const name of options.body.labels) {
          if (!labeledIssue.labels.some((label) => label.name === name))
            labeledIssue.labels.push({ name });
        }
        return labeledIssue.labels;
      }
      throw new Error(`Unsupported local API operation: ${method} ${path}`);
    },
    async list(path, key) {
      if (path.startsWith(`repos/${repo}/pulls?`)) return openClaimPulls;
      const checks = path.match(
        /^repos\/acme\/service\/commits\/([a-f0-9]{40})\/check-runs(?:\?|$)/,
      );
      if (checks) {
        requests.push({ path, key });
        assert.equal(key, "check_runs");
        const runs = checkRuns.get(checks[1]);
        if (runs instanceof Error) throw runs;
        return runs || [];
      }
      const match = path.match(/\/issues\/(\d+)\/comments$/);
      if (match) return comments.get(Number(match[1])) || [];
      const dependencyMatch = path.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
      if (dependencyMatch) return blockers.get(Number(dependencyMatch[1])) || [];
      if (path.endsWith("/pulls/7/files"))
        return [
          {
            filename: "src/outcome.mjs",
            status: "modified",
            patch: `+${pull.head.sha}`,
            sha: pull.head.sha,
          },
        ];
      if (path.endsWith("/pulls/7/reviews")) return publishedReviews;
      const pullListing = path.match(/^(.*\/pulls\/\d+)\/(reviews|comments)$/);
      if (pullListing) {
        const evidence = reviewPulls.get(pullListing[1]);
        if (pullListing[2] === "comments" && evidence) return evidence.findings;
        if (evidence?.reviews instanceof Error) throw evidence.reviews;
        if (evidence) return evidence.reviews;
      }
      throw new Error(`Unsupported local API listing: ${path}`);
    },
  };
  const reviewerApi = {
    async request(path, options = {}) {
      requests.push({ identity: "reviewer", path, ...options });
      assert.equal(path, `repos/${repo}/pulls/7/reviews`);
      assert.equal(options.method, "POST");
      const response = {
        id: publishedReviews.length + 1,
        user: { login: "reviewer[bot]", id: 10102, type: "Bot" },
        commit_id: options.body.commit_id,
        state: { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[
          options.body.event
        ],
      };
      publishedReviews.push(response);
      return response;
    },
  };
  const newOrchestrator = (orchestratorStore = store) => {
    const orchestrator = new LocalOrchestrator({
      api,
      reviewerApi,
      project,
      repo,
      writer: "writer[bot]",
      reviewer: "reviewer[bot]",
      writerId: 10101,
      reviewerId: 10102,
      config,
      store: orchestratorStore,
    });
    // Keep reviews offline: unless a test supplies Git, the default branch is current.
    const review = orchestrator.review.bind(orchestrator);
    orchestrator.review = (number, data, options = {}) =>
      review(number, data, { git: currentDefaultBranchGit, ...options });
    return orchestrator;
  };
  const assessment = (overrides = {}) => ({
    version: 1,
    issue: 1,
    digest: issueDigest(issue),
    ready: true,
    blockers: [],
    questions: [],
    checklist: Object.fromEntries(
      ["scope", "acceptance", "validation", "dependencies", "alignment"].map((name) => [
        name,
        true,
      ]),
    ),
    tdd: { required: true, reason: null },
    ...overrides,
  });
  const review = (overrides = {}) => ({
    version: 1,
    pr: 7,
    head: pull.head.sha,
    round: 1,
    verdict: "APPROVE",
    blockers: [],
    rethink: false,
    conflicts: false,
    body: "Accepted outcome verified",
    ...overrides,
  });
  return {
    config,
    api,
    reviewerApi,
    orchestrator: newOrchestrator(),
    newOrchestrator,
    project,
    item,
    issue,
    issues,
    pull,
    blockers,
    requests,
    moves,
    comments,
    openClaimPulls,
    publishedReviews,
    linkedReviewPulls,
    reviewPulls,
    checkRuns,
    assessment,
    review,
  };
}

export function openNativeDependency(f) {
  const dependency = {
    number: nativeBlockerNumber,
    repository_url: `https://api.github.com/repos/${repo}`,
    state: "open",
  };
  f.blockers.set(1, [dependency]);
  return dependency;
}

/** Builds a native blocker closed as completed. */
export function completedBlocker() {
  return {
    number: nativeBlockerNumber,
    repository_url: `https://api.github.com/repos/${repo}`,
    state: "closed",
    state_reason: "completed",
  };
}

/** Settles an operation so an unexpected refusal fails as an assertion, not an error. */
export async function proceeds(operation) {
  const outcome = await operation().then(
    (value) => ({ value }),
    (error) => ({ refusal: error.message }),
  );
  assert.equal(outcome.refusal, undefined);
  return outcome.value;
}

export function readableIssueComments(f) {
  return (f.comments.get(1) || []).map(({ body }) =>
    body.replace(/^\`\`\`[^\n]*\n[\s\S]*?^\`\`\`[^\n]*$/gm, ""),
  );
}

export function hasReadableBlocker(f, report) {
  return readableIssueComments(f).some(
    (comment) => comment.includes(report.blocker) && comment.includes(report.action),
  );
}

export async function inTaskRepository(
  t,
  run,
  { foreignPath = false, defaultBranch = "main", tddRequired = false, closingIssueNodes } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "grait-task-cleanup-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "service");
  const worktree = join(root, foreignPath ? "operator-checkouts" : "service-worktrees", "issue-1");
  const scratchRoot = join(cwd, ".git", "grait-setup", "issue-scratch");
  const scratch = join(scratchRoot, "issue-1");
  const branch = "agent/issue-1";
  const git = (...args) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  await mkdir(cwd);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  await writeFile(join(scratch, "notes"), "completed task scratch");
  const { dev, ino } = await stat(scratch);
  const scratchIdentity = { dev, ino };
  git("init", "--initial-branch=main");
  git("config", "user.name", "Cleanup Test");
  git("config", "user.email", "cleanup@example.test");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  git("commit", "--allow-empty", "-m", "Base");
  git("commit", "--allow-empty", "-m", "Main history");
  await mkdir(resolve(worktree, ".."), { recursive: true });
  git("worktree", "add", "-b", branch, worktree);
  await writeFile(join(worktree, "delivery.txt"), "delivered content");
  git("-C", worktree, "add", "delivery.txt");
  git("-C", worktree, "commit", "-m", "Deliver issue");
  const head = git("-C", worktree, "rev-parse", "HEAD");
  git("merge", "--squash", branch);
  git("commit", "-m", "Squash merge issue");
  assert.ok(!git("rev-list", "main").split("\n").includes(head));

  const reservations = new Set();
  const f = createOrchestratorFixture({
    defaultBranch,
    closingIssueNodes,
    store: {
      prepareIssueArtifacts() {},
      hasIssueReservation: (issue) => reservations.has(issue),
      issueScratchIdentity: (issue) => (issue === 1 ? scratchIdentity : null),
    },
  });
  await f.orchestrator.ready(
    1,
    f.assessment({
      tdd: {
        required: tddRequired,
        reason: tddRequired ? null : "Fixture uses a TDD-exempt claim",
      },
    }),
  );
  await f.orchestrator.claim(1);
  Object.assign(f.pull, {
    merged: true,
    state: "closed",
    merge_commit_sha: git("rev-parse", "main"),
  });
  Object.assign(f.pull.head, { ref: branch, sha: head });

  const previousCwd = process.cwd();
  process.chdir(cwd);
  try {
    await run({
      f,
      git,
      cwd,
      branch,
      head,
      worktree,
      scratch,
      scratchRoot,
      scratchIdentity,
      reservations,
    });
  } finally {
    process.chdir(previousCwd);
  }
}

export function seedState(f, number, state) {
  f.comments.set(number, [
    {
      id: 500 + number,
      user: { login: "writer[bot]", id: 10101, type: "Bot" },
      body:
        "<!-- workflow-state:v1 -->\n\n```json\n" +
        JSON.stringify({ version: 1, number, ...state }) +
        "\n```",
    },
  ]);
}

export function addInProgressStories(f, count) {
  for (let index = 0; index < count; index++) {
    f.project.items.push({
      id: `busy-${index}`,
      status: f.config.statuses.inProgress,
      content: { __typename: "Issue", number: 30 + index, repository: { nameWithOwner: repo } },
    });
  }
}

export function addReviewStory(
  f,
  {
    number = 20,
    repository = "another/repository",
    currentHead = head,
    reviews = [],
    includePull = true,
    findings = [],
  } = {},
) {
  const item = {
    id: `review-${number}`,
    status: f.config.statuses.review,
    content: { __typename: "Issue", number, repository: { nameWithOwner: repository } },
  };
  f.project.items.push(item);
  const pullNumber = number + 100;
  const nodes = includePull
    ? [
        {
          number: pullNumber,
          state: "OPEN",
          isDraft: false,
          headRefOid: currentHead,
          repository: { nameWithOwner: repository },
          reviewThreads: {
            nodes: findings.map((finding) => ({
              isResolved: false,
              comments: { nodes: [finding] },
            })),
            pageInfo: { hasNextPage: false },
          },
        },
      ]
    : [];
  f.linkedReviewPulls.set(`${repository}#${number}`, nodes);
  const evidence = {
    pull: {
      number: pullNumber,
      state: "open",
      draft: false,
      head: { sha: currentHead },
    },
    reviews,
    findings,
  };
  if (includePull) f.reviewPulls.set(`repos/${repository}/pulls/${pullNumber}`, evidence);
  return { item, nodes, evidence };
}

export function reviewDecision(state, reviewer, { id = reviewer, commit = head, body = "" } = {}) {
  return {
    id,
    user: { id: reviewer, login: `reviewer-${reviewer}`, type: reviewer === 1 ? "Bot" : "User" },
    state,
    commit_id: commit,
    submitted_at: new Date(Date.UTC(2026, 10, 23, 19, 0, id)).toISOString(),
    body,
  };
}

const recoveryCheck = { name: "Integration", appId: 18 };

export const recoveryTestFile = "tests/outcome.test.mjs";

const recoveryTestId = `${recoveryTestFile}::outcome satisfies the issue`;

const recoveryFixtureFile = "tests/helpers/outcome-fixture.mjs";

/** A fixture module under a configured protected path, used by the protected-merge updates. */
const protectedRecoveryFixtureFile = "config/outcome-fixture.mjs";

/** Builds real Green and candidate commits for recovery, with mocked GitHub state. */
export async function createReviewRecoveryFixture(t, update) {
  const f = createOrchestratorFixture({ ci: { requiredChecks: [recoveryCheck] } });
  const root = await realpath(await mkdtemp(join(tmpdir(), "grait-review-recovery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runGit = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commitFile = async (path, content) => {
    await mkdir(resolve(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
    runGit("add", "--", path);
    runGit("commit", "-m", `Update ${path}`);
    return runGit("rev-parse", "HEAD");
  };
  runGit("init", "--initial-branch=main");
  runGit("config", "user.name", "Review Recovery Test");
  runGit("config", "user.email", "review-recovery@example.test");
  runGit("config", "commit.gpgsign", "false");
  runGit("remote", "add", "origin", `https://github.com/${repo}.git`);
  const protectedMerge = update.startsWith("protected-merge");
  const fixtureMerge = update.startsWith("fixture-merge") || protectedMerge;
  // Protected-merge updates repeat the matching fixture-merge history on a protected path.
  const mergeUpdate = protectedMerge ? update.replace(/^protected/, "fixture") : update;
  const fixtureFile = protectedMerge ? protectedRecoveryFixtureFile : recoveryFixtureFile;
  const changedAttributes = mergeUpdate === "fixture-merge-attributes";
  const gitlinkConflict = mergeUpdate === "fixture-merge-gitlink";
  const gitlinkPath = "src/subproject";
  const stageGitlink = (target) =>
    runGit("update-index", "--add", "--cacheinfo", `160000,${target},${gitlinkPath}`);
  const commitGitlink = (target) => {
    stageGitlink(target);
    runGit("commit", "-m", "Update gitlink");
    return runGit("rev-parse", "HEAD");
  };
  const fixtureNote = "// Fixture note.";
  const fixtureSource = [
    "export const upstream = 'before';",
    "",
    fixtureNote,
    "",
    "export const branch = 'before';",
    "",
  ].join("\n");
  if (fixtureMerge) {
    const initialFixture = await commitFile(fixtureFile, fixtureSource);
    if (gitlinkConflict) commitGitlink(initialFixture);
  }
  const baseline = await commitFile("src/outcome.mjs", "export default false;\n");
  const branch = f.pull.head.ref;
  runGit("switch", "-c", branch);
  const branchFixture = (
    changedAttributes ? fixtureSource.replace(fixtureNote, "// PR fixture note.") : fixtureSource
  ).replace("branch = 'before'", "branch = 'accepted'");
  if (fixtureMerge) await commitFile(fixtureFile, branchFixture);
  const fixtureImport = fixtureMerge
    ? `import { branch } from ${JSON.stringify(relative(dirname(recoveryTestFile), fixtureFile).replace(/^(?!\.)/, "./"))};`
    : "";
  const checkFixture = fixtureMerge ? 'assert.equal(branch, "accepted");' : "";
  const testSource = `import test from "node:test";
import assert from "node:assert/strict";
import outcome from "../src/outcome.mjs";
${fixtureImport}
test("outcome satisfies the issue", () => {
  ${checkFixture}
  assert.equal(outcome, true);
});
`;
  const redHead = await commitFile(recoveryTestFile, testSource);
  const sourceHead = await commitFile("src/outcome.mjs", "export default true;\n");
  const previousHead = gitlinkConflict ? commitGitlink(sourceHead) : sourceHead;
  let trustedBase = baseline;
  if (fixtureMerge) {
    runGit("switch", "main");
    const changedExport = mergeUpdate === "fixture-merge-conflict" ? "branch" : "upstream";
    const upstreamFixture = await commitFile(
      fixtureFile,
      changedAttributes
        ? fixtureSource.replace(fixtureNote, "// Upstream fixture note.")
        : fixtureSource.replace(`${changedExport} = 'before'`, `${changedExport} = 'upstream'`),
    );
    trustedBase = gitlinkConflict
      ? commitGitlink(upstreamFixture)
      : await commitFile("src/outcome.mjs", "export default null;\n");
    runGit("switch", branch);
    if (changedAttributes) await commitFile(".gitattributes", `${fixtureFile} merge=union\n`);
    assert.throws(() => runGit("merge", "--no-edit", "main"), { status: 1 });
    const conflictPaths = [gitlinkConflict ? gitlinkPath : "src/outcome.mjs"];
    if (mergeUpdate === "fixture-merge-conflict") conflictPaths.push(fixtureFile);
    assert.deepEqual(
      runGit("diff", "--name-only", "--diff-filter=U").split("\n"),
      conflictPaths.sort(),
    );
    if (gitlinkConflict) {
      stageGitlink(previousHead);
    } else {
      await writeFile(
        join(root, "src/outcome.mjs"),
        "export default true;\n// Resolve the source conflict.\n",
      );
      runGit("add", "src/outcome.mjs");
    }
    if (mergeUpdate === "fixture-merge-conflict") {
      // Selecting the PR version leaves the path unchanged from the first parent.
      await writeFile(join(root, fixtureFile), branchFixture);
      runGit("add", fixtureFile);
    }
    if (update === "fixture-merge-mode") runGit("update-index", "--chmod=+x", fixtureFile);
    runGit("commit", "-m", "Merge trusted main");
    if (changedAttributes) {
      runGit("rm", ".gitattributes");
      runGit("commit", "-m", "Remove temporary merge attributes");
    }
    if (update === "fixture-merge-later-edit") {
      await commitFile(fixtureFile, branchFixture);
    }
  } else if (["merge", "octopus", "untrusted-merge", "update-branch"].includes(update)) {
    runGit("switch", "main");
    if (update === "untrusted-merge") {
      runGit("switch", "-c", "side");
    }
    if (update === "update-branch") {
      // Trusted main brought in only workflow and dependency manifest changes.
      await commitFile(".github/workflows/ci.yml", "name: CI\n");
      await commitFile("package.json", '{"devDependencies":{"tool":"1.0.1"}}\n');
    }
    const merged =
      update === "update-branch"
        ? await commitFile("package-lock.json", '{"lockfileVersion":3}\n')
        : await commitFile("config/main-only.json", '{"value":true}\n');
    if (update !== "untrusted-merge") trustedBase = merged;
    runGit("switch", branch);
    if (update === "octopus") {
      // Record an unusual three-parent merge, even though its extra parent is redundant.
      runGit("merge", "--no-commit", merged);
      const tree = runGit("write-tree");
      const octopus = runGit(
        "commit-tree",
        tree,
        "-p",
        previousHead,
        "-p",
        merged,
        "-p",
        baseline,
        "-m",
        "Octopus",
      );
      runGit("reset", "--hard", octopus);
    } else {
      runGit("merge", "--no-edit", merged);
    }
  } else if (update === "tests") {
    await commitFile(recoveryTestFile, `${testSource}// An edit to the accepted test.\n`);
  } else if (update === "transient-test-edit") {
    await commitFile(recoveryTestFile, `${testSource}// An edit to the accepted test.\n`);
    await commitFile(recoveryTestFile, testSource);
  } else if (update === "new-test") {
    await commitFile("tests/new.test.mjs", "// A new PR-specific test path.\n");
  } else if (update === "scope") {
    await commitFile("config/unrelated.json", "{}\n");
  } else if (update === "diverged") {
    runGit("reset", "--hard", baseline);
    await commitFile("docs/project/outcome.md", "An independently rewritten head.\n");
  } else {
    await commitFile("docs/project/outcome.md", "Explain the delivered outcome.\n");
  }
  const candidate = runGit("rev-parse", "HEAD");
  const acceptanceDigest = issueDigest(f.issue);
  const expectedFailures = [recoveryTestId];
  const testFiles = [recoveryTestFile];
  const runner = {
    command: ["node", "{nodeAdapter}", "{testFiles}"],
    filePatterns: ["tests/*.test.mjs"],
  };
  f.config.tdd = { ...f.config.tdd, runner };
  f.config.protectedPaths = [...f.config.protectedPaths, "config/"];
  f.item.status = f.config.statuses.review;
  f.pull.head.sha = candidate;
  f.pull.base.sha = trustedBase;
  const linkedPull = {
    number: 7,
    repository: { nameWithOwner: repo },
    state: "OPEN",
    isDraft: false,
    headRefOid: candidate,
  };
  f.linkedReviewPulls.set(`${repo}#1`, [linkedPull]);
  f.openClaimPulls.push(f.pull);
  const apiRequest = f.api.request.bind(f.api);
  f.api.request = async (...args) => structuredClone(await apiRequest(...args));
  const priorReview = {
    ...f.review({ head: previousHead, round: 1 }),
    patch: "previous-reviewed-patch",
  };
  f.publishedReviews.push({
    ...reviewDecision("APPROVED", "reviewer[bot]", { id: 10102, commit: previousHead }),
    id: 1,
  });
  seedState(f, 7, { reviews: [priorReview] });
  const binding = { root, issue: 1, acceptanceDigest, expectedFailures, runner, testFiles };
  let previousTdd = {
    ...createHandoff({ issue: 1, branch, head: redHead, baseline, acceptanceDigest }),
    expectedFailures,
  };
  const red = await verifyCommits({ ...binding, head: redHead, baseline, phase: "red" });
  previousTdd = handoffToImplementer(previousTdd, red, expectedFailures);
  const green = await verifyCommits({
    ...binding,
    head: previousHead,
    baseline: redHead,
    phase: "green",
  });
  previousTdd = completeImplementation({ ...previousTdd, head: previousHead }, green);
  const claim = { issue: 1, branch, digest: acceptanceDigest };
  seedState(f, 1, {
    claim,
    triagedDigest: acceptanceDigest,
    triage: f.assessment(),
    tdd: previousTdd,
  });
  const check = (status, conclusion) =>
    f.checkRuns.set(candidate, [
      {
        id: 100,
        name: recoveryCheck.name,
        app: { id: recoveryCheck.appId },
        head_sha: candidate,
        status,
        conclusion,
      },
    ]);
  check("completed", "success");
  const git = (program, args, options) => {
    const localArgs = args.map((arg) => (arg === `https://github.com/${repo}.git` ? root : arg));
    return command(program, localArgs, { cwd: root, ...options });
  };
  const verification = [];
  const resume = (verify = verifyCommits) => {
    // On the unchanged baseline, the missing recovery operation is an assertion failure.
    const orchestrator = f.newOrchestrator();
    assert.equal(typeof orchestrator.resumeReview, "function");
    return orchestrator.resumeReview(7, {
      root,
      git,
      verify: async (options) => {
        verification.push(options);
        return verify(options);
      },
    });
  };
  const push = async () => {
    const advanced = await commitFile("docs/project/another.md", "A concurrent push.\n");
    f.pull.head.sha = advanced;
    linkedPull.headRefOid = advanced;
    return advanced;
  };
  const comparison = () => runGit("diff", `${f.pull.base.sha}...${candidate}`);
  const advanceBase = async () => {
    runGit("switch", "main");
    const advanced = await commitFile("config/after-review.json", "{}\n");
    runGit("switch", branch);
    f.pull.base.sha = advanced;
  };
  const ledger = async (number) => (await f.newOrchestrator().ledger.load(number)).state;
  return {
    ...f,
    advanceBase,
    comparison,
    claim,
    previousTdd,
    priorReview,
    candidate,
    check,
    push,
    resume,
    ledger,
    verification,
    root,
    git,
    previousHead,
    baseline,
  };
}

/** Creates a bare remote whose default branch has moved relative to the coordinator checkout. */
export async function remoteDefaultBranch(t, f, mode) {
  const directory = await mkdtemp(join(tmpdir(), "grait-default-branch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote.git");
  execFileSync("git", ["clone", "--quiet", "--bare", f.root, remote]);
  const local = execFileSync("git", ["rev-parse", "refs/heads/main"], {
    cwd: f.root,
    encoding: "utf8",
  }).trim();
  const work = join(directory, "work");
  execFileSync("git", ["clone", "--quiet", remote, work]);
  const gitIn = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  let remoteTip = local;
  if (mode !== "equal") {
    if (mode === "diverged") {
      gitIn(f.root, "switch", "--quiet", "main");
      await writeFile(join(f.root, "local-only.md"), "local\n");
      gitIn(f.root, "add", "local-only.md");
      gitIn(f.root, "commit", "-q", "-m", "local only");
    }
    gitIn(work, "switch", "--quiet", "-C", "main", local);
    await writeFile(join(work, "remote-only.md"), "remote\n");
    gitIn(work, "add", "remote-only.md");
    gitIn(work, "commit", "-q", "-m", "remote only");
    remoteTip = gitIn(work, "rev-parse", "HEAD");
    gitIn(work, "push", "-q", "origin", "main");
    if (mode === "diverged") gitIn(f.root, "switch", "--quiet", f.pull.head.ref);
  }
  const localTip = execFileSync("git", ["rev-parse", "refs/heads/main"], {
    cwd: f.root,
    encoding: "utf8",
  }).trim();
  const git = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === `https://github.com/${repo}.git` ? remote : arg)),
      { cwd: f.root, ...options },
    );
  return { git, localTip, remoteTip };
}

/** Creates a coordinator checkout whose local default branch may differ from its remote. */
export async function coordinatorCheckout(t, mode) {
  const directory = await mkdtemp(join(tmpdir(), "grait-review-delegation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  const gitIn = (cwd, ...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  const commitIn = async (cwd, name) => {
    await writeFile(join(cwd, name), `${name}\n`);
    gitIn(cwd, "add", name);
    gitIn(cwd, "commit", "-q", "-m", name);
    return gitIn(cwd, "rev-parse", "HEAD");
  };
  await mkdir(remote);
  gitIn(remote, "init", "-q", "--initial-branch=main");
  await commitIn(remote, "base.md");
  gitIn(directory, "clone", "-q", remote, root);
  if (mode === "diverged") await commitIn(root, "local-only.md");
  if (mode !== "equal") await commitIn(remote, "remote-only.md");
  const git = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === `https://github.com/${repo}.git` ? remote : arg)),
      { cwd: root, ...options },
    );
  return {
    root,
    git,
    localTip: gitIn(root, "rev-parse", "refs/heads/main"),
    remoteTip: gitIn(remote, "rev-parse", "refs/heads/main"),
  };
}
