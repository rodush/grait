import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { issueDigest } from "../scripts/lib/policy.mjs";
import { command } from "../scripts/lib/setup-process.mjs";
import { verifyCommits } from "../scripts/lib/verification.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  sourceRoot,
  cleanupTaskArtifacts,
  repo,
  head,
  createOrchestratorFixture,
  openNativeDependency,
  readableIssueComments,
  hasReadableBlocker,
  inTaskRepository,
  seedState,
  addInProgressStories,
  addReviewStory,
  reviewDecision,
  recoveryTestFile,
  createReviewRecoveryFixture,
  remoteDefaultBranch,
  coordinatorCheckout,
} from "./helpers/local-orchestrator.mjs";

const setupStateUrl = pathToFileURL(resolve(sourceRoot, "scripts/lib/setup-state.mjs"));
const { SetupState } = await import(setupStateUrl);
test("local triage records fresh readiness and claims once without workflow dispatch", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  assert.equal(f.item.status, f.config.statuses.ready);
  const first = await f.orchestrator.claim(1);
  assert.ok(first);
  assert.equal(f.item.status, f.config.statuses.inProgress);
  const moveCount = f.moves.length;
  const second = await f.orchestrator.claim(1);
  assert.deepEqual(second, first);
  assert.equal(f.moves.length, moveCount);
  assert.ok(!f.requests.some(({ path }) => /\/actions\/|\/dispatches/.test(path)));
});

test("local readiness cannot invent native blockers or accept unanswered questions", async () => {
  for (const change of [{ blockers: ["acme/service#2"] }, { questions: ["Which outcome?"] }]) {
    const f = createOrchestratorFixture();
    await assert.rejects(() => f.orchestrator.ready(1, f.assessment(change)));
    assert.equal(f.item.status, f.config.statuses.backlog);
    assert.ok(
      !f.requests.some(({ path, method }) => path.includes("/dependencies/") && method !== "GET"),
    );
  }
});

test("local claiming rejects stale scope and native blocker-set changes", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  f.issue.body = "Changed acceptance criteria";
  await assert.rejects(() => f.orchestrator.claim(1));
  assert.equal(f.item.status, f.config.statuses.ready);
  const g = createOrchestratorFixture();
  await g.orchestrator.ready(1, g.assessment());
  g.blockers.set(1, [
    {
      number: 2,
      repository_url: "https://api.github.com/repos/acme/service",
      state: "closed",
      state_reason: "completed",
    },
  ]);
  await assert.rejects(() => g.orchestrator.claim(1));
  assert.equal(g.item.status, g.config.statuses.ready);
});

test("a stale In Progress claim points to scope recovery", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  f.issue.body = "Corrected acceptance criteria";

  await assert.rejects(() => f.newOrchestrator().claim(1), /rescope/);
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("scope recovery rebinds the same In Progress claim and invalidates its Green handoff", async () => {
  const f = createOrchestratorFixture();
  assert.equal(typeof f.orchestrator.rescope, "function");
  await f.orchestrator.ready(1, f.assessment());
  const original = await f.orchestrator.claim(1);
  const { state } = await f.orchestrator.ledger.load(1);
  const oldGreen = {
    issue: 1,
    branch: original.branch,
    phase: "review",
    owner: "reviewer",
    head,
    acceptanceDigest: original.digest,
  };
  state.tdd = oldGreen;
  await f.orchestrator.ledger.save(1);
  const movesBeforeRecovery = f.moves.slice();

  f.issue.body = "Corrected acceptance criteria";
  const revised = f.assessment();
  f.pull.draft = true;
  f.openClaimPulls.push(f.pull);
  await f.newOrchestrator().rescope(1, revised);

  const resumed = f.newOrchestrator();
  const recovered = await resumed.claim(1);
  assert.equal(recovered.issue, original.issue);
  assert.equal(recovered.branch, original.branch);
  assert.equal(recovered.digest, revised.digest);
  assert.notEqual(recovered.digest, original.digest);
  assert.equal(f.item.status, f.config.statuses.inProgress);
  assert.deepEqual(f.moves, movesBeforeRecovery);

  const { state: recoveredState } = await resumed.ledger.load(1);
  assert.equal(recoveredState.triage.digest, revised.digest);
  assert.equal(recoveredState.triagedDigest, revised.digest);
  assert.equal(recoveredState.tdd, undefined);

  f.pull.draft = false;
  await assert.rejects(() => f.newOrchestrator().sync(7), /Green evidence/);
  assert.equal(f.item.status, f.config.statuses.inProgress);

  recoveredState.tdd = oldGreen;
  await resumed.ledger.save(1);
  await assert.rejects(() => f.newOrchestrator().sync(7), /Green evidence/);
  assert.equal(f.item.status, f.config.statuses.inProgress);

  recoveredState.tdd = { ...oldGreen, acceptanceDigest: revised.digest };
  await resumed.ledger.save(1);
  const savedLedger = f.comments.get(1)[0].body;
  await assert.rejects(() => f.newOrchestrator().rescope(1, revised));
  assert.equal(f.comments.get(1)[0].body, savedLedger);
  assert.equal((await f.newOrchestrator().sync(7)).status, f.config.statuses.review);
});

test("scope recovery verifies revised tests after an interrupted Red handoff", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "grait-rescope-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "--initial-branch=agent/issue-1");
  git("config", "user.name", "Recovery Test");
  git("config", "user.email", "recovery@example.test");
  git("config", "commit.gpgsign", "false");

  const store = { release() {} };
  const f = createOrchestratorFixture({ store });
  const testFile = "tests/outcome.test.mjs";
  const expectedPath = join(cwd, ".git", "expected.json");
  Object.assign(f.config, {
    allowedWritePaths: ["tests/**", "outcome.mjs"],
    protectedPaths: [],
    tdd: {
      ...f.config.tdd,
      testPatterns: ["tests/*.test.mjs"],
      implementationPaths: ["outcome.mjs"],
      runner: { command: [process.execPath, "{nodeAdapter}", "{testFiles}"] },
    },
  });

  await mkdir(join(cwd, "tests"));
  await writeFile(join(cwd, "outcome.mjs"), "export const outcome = 1;\n");
  // Declare the fixture's own controller so the CLI freshness gate never targets the source repository.
  await writeFile(
    join(cwd, "workflow.config.json"),
    JSON.stringify({ controllerRepository: repo }),
  );
  async function commitTest(name, expected) {
    await writeFile(
      join(cwd, testFile),
      `import { strictEqual } from "node:assert";
import test from "node:test";
import { outcome } from "../outcome.mjs";
test(${JSON.stringify(name)}, () => strictEqual(outcome, ${expected}));
`,
    );
    git("add", testFile);
    git("commit", "-m", name);
    await writeFile(expectedPath, JSON.stringify([`${testFile}::${name}`]));
    return git("rev-parse", "HEAD");
  }
  git("add", "outcome.mjs", "workflow.config.json");
  const passingBaseline = await commitTest("Original passing behavior", 1);

  // Substitute the live GitHub context while exercising the CLI against real committed snapshots.
  const cli = pathToFileURL(resolve(sourceRoot, "scripts/orchestrator.mjs"));
  const contextKey = "grait.scope-recovery.test-context";
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === cli.href && specifier === "./lib/local-context.mjs") {
        const source = `export const localContext = async () => globalThis[Symbol.for("${contextKey}")];`;
        return {
          shortCircuit: true,
          url: `data:text/javascript,${encodeURIComponent(source)}`,
        };
      }
      return nextResolve(specifier, context);
    },
  });
  const { orchestratorMain } = await import(cli);
  hook.deregister();
  globalThis[Symbol.for(contextKey)] = {
    ...f,
    repo,
    writerId: 10101,
    reviewerId: 10102,
    store,
  };
  const initialCwd = process.cwd();
  const initialArgv = process.argv;
  const output = t.mock.method(console, "log", () => {});
  async function run(...args) {
    process.argv = [process.execPath, fileURLToPath(cli), ...args, "--issue", "1"];
    await orchestratorMain();
  }

  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  // Refuse every non-local Git transport: the CLI under test must never consult a live remote.
  const initialAllowedProtocols = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = "file";
  process.chdir(cwd);
  try {
    await run("worktree");
    const interruptedRed = await commitTest("Superseded acceptance", 2);
    await run("verify", "--phase", "red", "--expected", expectedPath);

    f.issue.body = "Revised acceptance criteria";
    await writeFile(join(cwd, ".git", "triage.json"), JSON.stringify(f.assessment()));
    await run("rescope", "--file", join(cwd, ".git", "triage.json"));
    await run("worktree");
    assert.equal(git("rev-parse", "HEAD"), interruptedRed);

    const revisedRed = await commitTest("Revised acceptance", 3);
    await assert.doesNotReject(() => run("verify", "--phase", "red", "--expected", expectedPath));
    const { state } = await f.newOrchestrator().ledger.load(1);
    assert.equal(state.tdd.baseline, passingBaseline);
    assert.equal(state.tdd.head, revisedRed);
    assert.equal(state.tdd.acceptanceDigest, f.assessment().digest);
  } finally {
    output.mock.restore();
    process.argv = initialArgv;
    process.chdir(initialCwd);
    if (initialAllowedProtocols === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = initialAllowedProtocols;
    delete globalThis[Symbol.for(contextKey)];
  }
});

test("scope recovery accepts a changed native blocker set after all blockers complete", async () => {
  const f = createOrchestratorFixture();
  assert.equal(typeof f.orchestrator.rescope, "function");
  await f.orchestrator.ready(1, f.assessment());
  const original = await f.orchestrator.claim(1);
  const blocker = {
    number: 2,
    repository_url: "https://api.github.com/repos/acme/service",
    state: "open",
  };
  f.blockers.set(1, [blocker]);
  const revised = f.assessment({ blockers: ["acme/service#2"] });
  const savedLedger = f.comments.get(1)[0].body;

  await assert.rejects(() => f.newOrchestrator().rescope(1, revised));
  assert.equal(f.comments.get(1)[0].body, savedLedger);

  blocker.state = "closed";
  blocker.state_reason = "completed";
  await f.newOrchestrator().rescope(1, revised);
  assert.equal((await f.newOrchestrator().claim(1)).branch, original.branch);
  const { state } = await f.newOrchestrator().ledger.load(1);
  assert.deepEqual(state.triage.blockers, revised.blockers);
});

test("scope recovery leaves active state intact when its prerequisites fail", async () => {
  const f = createOrchestratorFixture();
  assert.equal(typeof f.orchestrator.rescope, "function");
  const oldAssessment = f.assessment();
  await f.orchestrator.ready(1, oldAssessment);
  await f.orchestrator.claim(1);
  f.issue.title = "Corrected feature scope";
  const revised = f.assessment();
  const savedLedger = f.comments.get(1)[0].body;
  const savedMoves = f.moves.slice();

  for (const invalid of [
    oldAssessment,
    f.assessment({ ready: false }),
    f.assessment({ blockers: ["acme/service#2"] }),
  ]) {
    await assert.rejects(() => f.newOrchestrator().rescope(1, invalid));
  }

  f.issue.labels = [{ name: f.config.labels.paused }];
  await assert.rejects(() => f.newOrchestrator().rescope(1, revised));
  f.issue.labels = [];
  f.item.status = f.config.statuses.review;
  await assert.rejects(() => f.newOrchestrator().rescope(1, revised));
  f.item.status = f.config.statuses.inProgress;
  f.openClaimPulls.push(f.pull);
  await assert.rejects(() => f.newOrchestrator().rescope(1, revised));
  f.openClaimPulls.pop();
  assert.equal(f.comments.get(1)[0].body, savedLedger);
  assert.deepEqual(f.moves, savedMoves);

  const { state } = await f.orchestrator.ledger.load(1);
  state.pendingClaim = { id: "uncertain-claim", digest: oldAssessment.digest };
  await f.orchestrator.ledger.save(1);
  const pendingLedger = f.comments.get(1)[0].body;
  await assert.rejects(() => f.newOrchestrator().rescope(1, revised));
  assert.equal(f.comments.get(1)[0].body, pendingLedger);
  assert.deepEqual(f.moves, savedMoves);
});

test("local readiness keeps a blocked issue in Backlog until its dependencies complete", async () => {
  const f = createOrchestratorFixture();
  const blocker = openNativeDependency(f);
  const assessment = f.assessment({ blockers: [`${repo}#2`] });
  for (const state of ["open", "closed"]) {
    blocker.state = state;
    blocker.state_reason = "not_planned";
    await assert.rejects(() => f.orchestrator.ready(1, assessment), /acme\/service#2/);
    assert.equal(f.item.status, f.config.statuses.backlog);
    assert.equal(f.comments.size, 0);
  }
  blocker.state_reason = "completed";
  await f.orchestrator.ready(1, assessment);
  assert.equal(f.item.status, f.config.statuses.ready);
});

const operatorDecision = {
  blocker: "The acceptance criteria require both retaining and removing the legacy export.",
  action: "Confirm whether the legacy export must remain available.",
};

test("dependency-only triage stays in Backlog without an operator signal", async () => {
  const f = createOrchestratorFixture();
  const dependency = openNativeDependency(f);
  await f.orchestrator.ready(1, f.assessment({ ready: false, blockers: [`${repo}#2`] }));
  assert.equal(f.item.status, f.config.statuses.backlog);
  assert.deepEqual(f.issue.labels, []);
  assert.deepEqual(f.blockers.get(1), [dependency]);
});

test("ordinary triage questions surface the operator decision on the issue", async () => {
  const f = createOrchestratorFixture();
  const dependency = openNativeDependency(f);
  const question = "Should the release retain the legacy export or remove it?";
  await f.orchestrator.ready(
    1,
    f.assessment({ ready: false, blockers: [`${repo}#2`], questions: [question] }),
  );

  assert.equal(f.item.status, f.config.statuses.backlog);
  assert.deepEqual(f.blockers.get(1), [dependency]);
  assert.deepEqual(f.issue.labels, [{ name: f.config.labels.needsHuman }]);
  assert.ok(readableIssueComments(f).some((comment) => comment.includes(question)));
  await assert.rejects(() => f.newOrchestrator().claim(1), /paused|human/i);
});

test("triage publishes the configured label and a readable operator action only once", async () => {
  const f = createOrchestratorFixture();
  f.config.labels.needsHuman = "team:operator-input";
  f.issue.labels.push({ name: "existing-label" });
  const report = f.assessment({
    ready: false,
    humanAttention: operatorDecision,
  });

  await f.orchestrator.ready(1, report);
  assert.deepEqual(f.issue.labels.map(({ name }) => name).sort(), [
    "existing-label",
    "team:operator-input",
  ]);
  assert.equal(f.item.status, f.config.statuses.backlog);
  assert.ok(hasReadableBlocker(f, operatorDecision));
  await assert.rejects(() => f.newOrchestrator().ready(1, f.assessment()), /paused|human/i);
  await assert.rejects(() => f.newOrchestrator().claim(1), /paused|human/i);

  const firstComments = structuredClone(f.comments.get(1));
  await f.newOrchestrator().ready(1, report);
  assert.deepEqual(f.comments.get(1), firstComments);
  assert.equal(
    f.requests.filter(({ method, path }) => method === "POST" && path.endsWith("/labels")).length,
    1,
  );
});

test("operator clearance permits fresh triage while native dependencies still gate Ready", async () => {
  const f = createOrchestratorFixture();
  const dependency = openNativeDependency(f);
  const nativeRefs = { blockers: [`${repo}#2`] };
  await f.orchestrator.ready(
    1,
    f.assessment({
      ...nativeRefs,
      ready: false,
      humanAttention: operatorDecision,
    }),
  );
  assert.deepEqual(f.issue.labels, [{ name: f.config.labels.needsHuman }]);
  assert.deepEqual(f.blockers.get(1), [dependency]);

  // An authorized GitHub operator removes the human-attention label in GitHub.
  f.issue.labels = [];
  await assert.rejects(
    () => f.newOrchestrator().ready(1, f.assessment(nativeRefs)),
    /acme\/service#2/,
  );
  await f.newOrchestrator().ready(1, f.assessment({ ...nativeRefs, ready: false }));
  assert.equal(f.item.status, f.config.statuses.backlog);
  assert.deepEqual(f.issue.labels, []);

  f.issue.labels = [{ name: f.config.labels.paused }];
  await assert.rejects(
    () =>
      f
        .newOrchestrator()
        .ready(1, f.assessment({ ...nativeRefs, ready: false, humanAttention: operatorDecision })),
    /paused/i,
  );
  assert.deepEqual(f.issue.labels, [{ name: f.config.labels.paused }]);
  dependency.state = "closed";
  dependency.state_reason = "completed";
  await assert.rejects(() => f.newOrchestrator().ready(1, f.assessment(nativeRefs)), /paused/i);
  f.issue.labels = [];
  await f.newOrchestrator().ready(1, f.assessment(nativeRefs));
  assert.equal(f.item.status, f.config.statuses.ready);
});

test("delivery can report a blocker without dropping the current claim", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  const claim = await f.orchestrator.claim(1);
  const publishingScope = {
    blocker: "The accepted change requires a protected workflow file.",
    action: "Make the workflow change through the maintainer process.",
  };

  await assert.doesNotReject(() =>
    f.newOrchestrator().ready(1, f.assessment({ ready: false, humanAttention: publishingScope })),
  );
  assert.equal(f.item.status, f.config.statuses.inProgress);
  assert.deepEqual(f.issue.labels, [{ name: f.config.labels.needsHuman }]);
  assert.ok(hasReadableBlocker(f, publishingScope));
  await assert.rejects(() => f.newOrchestrator().claim(1), /paused|human/i);
  f.issue.labels = [];
  assert.deepEqual(await f.newOrchestrator().claim(1), claim);
});

test("review honors the linked issue's human-attention label", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  f.issue.labels.push({ name: f.config.labels.needsHuman });
  await assert.rejects(() => f.orchestrator.review(7, f.review()), /paused|human/i);
  assert.equal(f.publishedReviews.length, 0);
});

for (const configuredLimit of [undefined, 3, 7]) {
  const limit = configuredLimit ?? 5;
  test(`local readiness enforces the ${limit}-story Ready limit across the Project`, async () => {
    const f = createOrchestratorFixture();
    if (configuredLimit === undefined) delete f.config.maxReady;
    else f.config.maxReady = configuredLimit;
    const ready = f.config.statuses.ready;
    const backlog = f.config.statuses.backlog;
    f.project.items.push(
      ...Array.from({ length: limit - 2 }, (_, index) => ({
        status: ready,
        content: {
          __typename: "Issue",
          number: index + 20,
          repository: { nameWithOwner: "other/repo" },
        },
      })),
      { status: ready, content: null },
      { status: ready, isArchived: true },
      { status: ready, content: { __typename: "PullRequest" } },
    );
    await f.orchestrator.ready(1, f.assessment());
    assert.equal(f.item.status, ready);
    await f.orchestrator.ready(1, f.assessment());

    const next = { ...f.issue, number: 2, node_id: "issue-node-2" };
    f.issues.set(next.number, next);
    const assessment = f.assessment({ issue: next.number, digest: issueDigest(next) });
    await assert.rejects(
      () => f.orchestrator.ready(next.number, assessment),
      new RegExp(`Ready capacity is exhausted.*${limit}`),
    );
    assert.equal(f.project.find(repo, next.number), undefined);
    assert.equal(f.comments.has(next.number), false);

    await f.orchestrator.ready(1, f.assessment({ ready: false }));
    assert.equal(f.item.status, backlog);
    await f.orchestrator.ready(next.number, assessment);
    assert.equal(f.project.find(repo, next.number).status, ready);
  });
}

test("a replenishment pass fills only available Ready slots and reopens after a claim", async () => {
  const f = createOrchestratorFixture();
  delete f.config.maxReady;
  const { backlog, ready, inProgress, review } = f.config.statuses;
  const dependency = openNativeDependency(f);
  const assess = async (number, fields = {}) => {
    const issue = f.issues.get(number);
    return f.orchestrator.ready(
      number,
      f.assessment({ issue: number, digest: issueDigest(issue), ...fields }),
    );
  };
  const status = (number) => f.project.find(repo, number)?.status;
  const readyNumbers = () =>
    f.project.items.filter((item) => item.status === ready).map((item) => item.content.number);

  for (let number = 2; number <= 8; number++) {
    const issue = { ...f.issue, number, node_id: `issue-node-${number}` };
    f.issues.set(number, issue);
    await f.project.add(issue, repo);
  }
  f.project.items.push({
    status: review,
    content: {
      __typename: "Issue",
      number: 20,
      repository: { nameWithOwner: "other/repo" },
    },
  });

  await assess(1, { ready: false, blockers: [`${repo}#2`] });
  for (const number of [2, 3, 4, 5, 6]) await assess(number);
  assert.deepEqual(readyNumbers(), [2, 3, 4, 5, 6]);
  await assert.rejects(() => assess(7), /Ready capacity is exhausted/);
  assert.equal(status(1), backlog);
  assert.equal(status(7), backlog);
  assert.equal(status(8), backlog);

  await f.orchestrator.claim(2);
  await assess(7);
  assert.equal(status(2), inProgress);
  assert.deepEqual(readyNumbers(), [3, 4, 5, 6, 7]);
  assert.equal(status(1), backlog);

  await f.orchestrator.claim(3);
  dependency.state = "closed";
  dependency.state_reason = "completed";
  await assess(1, { blockers: [`${repo}#2`] });
  assert.deepEqual(readyNumbers(), [1, 4, 5, 6, 7]);
  assert.equal(status(8), backlog);
});

test("a small replenishment pass can exhaust eligible Backlog before filling Ready", async () => {
  const f = createOrchestratorFixture();
  const { backlog, ready } = f.config.statuses;
  openNativeDependency(f);
  const eligible = { ...f.issue, number: 2, node_id: "issue-node-2" };
  f.issues.set(eligible.number, eligible);
  await f.project.add(eligible, repo);

  await f.orchestrator.ready(1, f.assessment({ ready: false, blockers: [`${repo}#2`] }));
  await f.orchestrator.ready(2, f.assessment({ issue: 2, digest: issueDigest(eligible) }));

  assert.deepEqual(
    f.project.items.map(({ status, content }) => [content.number, status]),
    [
      [1, backlog],
      [2, ready],
    ],
  );
});

test("local claiming counts every active Project story and treats unknown work conservatively", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  f.project.items.push(
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `other-${index}`,
      status: f.config.statuses.inProgress,
      content: {
        __typename: "Issue",
        number: index + 20,
        repository: { nameWithOwner: "other/repo" },
      },
    })),
    { id: "opaque", status: f.config.statuses.inProgress, content: null },
  );
  await assert.rejects(() => f.orchestrator.claim(1));
  assert.equal(f.item.status, f.config.statuses.ready);
});

test("local claiming rejects paused issues and unadmitted outsiders", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  f.issue.labels.push({ name: f.config.labels.paused });
  await assert.rejects(() => f.orchestrator.claim(1));
  assert.equal(f.item.status, f.config.statuses.ready);
  const g = createOrchestratorFixture();
  g.issue.user.login = "outsider";
  await assert.rejects(() => g.orchestrator.ready(1, g.assessment()));
  assert.equal(g.item.status, g.config.statuses.backlog);
});

test("local review publishes through the separate reviewer at the exact current PR head", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  await f.orchestrator.review(7, f.review());
  assert.equal(f.publishedReviews.length, 1);
  assert.equal(f.publishedReviews[0].commit_id, head);
  assert.ok(
    f.requests.some(
      ({ path, body }) =>
        path.endsWith(`/statuses/${head}`) &&
        body.context === "Agent review" &&
        body.state === "success",
    ),
  );
  await assert.rejects(() => f.orchestrator.review(7, f.review()));
  assert.equal(f.publishedReviews.length, 1);
});

test("local review rejects stale heads and the PR author's own reviewer identity", async () => {
  const f = createOrchestratorFixture();
  await assert.rejects(() => f.orchestrator.review(7, f.review({ head: "b".repeat(40) })));
  assert.equal(f.publishedReviews.length, 0);
  f.pull.user = { login: "reviewer[bot]", id: 10102, type: "Bot" };
  await assert.rejects(() => f.orchestrator.review(7, f.review()));
  assert.equal(f.publishedReviews.length, 0);
});

test("review requires current successful check runs from every configured publisher", async () => {
  const candidate = "b".repeat(40);
  const requiredChecks = [
    { name: "Compile", appId: 17 },
    { name: "Integration", appId: 18 },
  ];
  const run = (required, overrides = {}) => ({
    id: 100,
    name: required.name,
    app: { id: required.appId },
    head_sha: candidate,
    status: "completed",
    conclusion: "success",
    details_url: "https://github.com/acme/service/actions/runs/12",
    ...overrides,
  });
  const compile = run(requiredChecks[0]);
  const integration = run(requiredChecks[1], { id: 110 });
  for (const [label, runs] of [
    ["missing", [compile]],
    ["unavailable", new Error("Check runs unavailable")],
    ["in progress", [compile, { ...integration, status: "in_progress", conclusion: null }]],
    ["failed", [compile, { ...integration, conclusion: "failure" }]],
    ["skipped", [compile, { ...integration, conclusion: "skipped" }]],
    ["wrong publisher", [compile, { ...integration, app: { id: 17 } }]],
    ["stale result", [compile, { ...integration, head_sha: head }]],
    [
      "newer rerun pending",
      [{ ...integration, id: 111, status: "queued", conclusion: null }, compile, integration],
    ],
  ]) {
    const f = createOrchestratorFixture({ ci: { requiredChecks } });
    f.pull.head.sha = candidate;
    f.checkRuns.set(
      head,
      [compile, integration].map((check) => ({ ...check, head_sha: head })),
    );
    f.checkRuns.set(candidate, runs);
    await assert.rejects(() => f.orchestrator.review(7, f.review()), undefined, label);
    assert.equal(f.publishedReviews.length, 0, label);
    assert.ok(
      f.requests.some(({ path }) =>
        path.startsWith(`repos/${repo}/commits/${candidate}/check-runs`),
      ),
      label,
    );
    assert.ok(!f.requests.some(({ path }) => path.includes(`/commits/${head}/check-runs`)), label);
  }

  const f = createOrchestratorFixture({ ci: { requiredChecks } });
  f.pull.head.sha = candidate;
  f.checkRuns.set(candidate, [
    integration,
    { ...integration, id: 109, conclusion: "failure" },
    { ...compile, id: 300, app: { id: 99 }, conclusion: "failure" },
    compile,
  ]);
  await f.orchestrator.review(7, f.review());
  assert.equal(f.publishedReviews.length, 1);
  assert.equal(f.publishedReviews[0].commit_id, candidate);
});

test("local review stops conflicting instructions before another automatic fix", async () => {
  const f = createOrchestratorFixture();
  const result = await f.orchestrator.review(
    7,
    f.review({ verdict: "REQUEST_CHANGES", blockers: ["behavior:wrong-result"], conflicts: true }),
  );
  assert.equal(result.action, "pause");
  assert.ok(
    !f.requests.some(({ path, body }) => path.includes("/statuses/") && body.state === "success"),
  );
});

test("conflicting reviews surface the operator action on the linked issue and preserve the review pause", async () => {
  const f = createOrchestratorFixture();
  f.config.labels.needsHuman = "team:operator-input";
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  await f.orchestrator.sync(7);

  const result = await f.orchestrator.review(
    7,
    f.review({ verdict: "REQUEST_CHANGES", conflicts: true }),
  );

  assert.equal(result.action, "pause");
  assert.equal(f.item.status, f.config.statuses.review);
  assert.equal(f.publishedReviews.length, 1);
  assert.deepEqual(f.issue.labels, [{ name: f.config.labels.needsHuman }]);
  assert.ok(
    readableIssueComments(f).some(
      (comment) => /conflict/i.test(comment) && /reconcil|resolv|decide|clarif/i.test(comment),
    ),
  );

  // Removing the issue label alone does not clear the separately recorded PR pause.
  f.issue.labels = [];
  f.pull.head.sha = "b".repeat(40);
  await assert.rejects(() => f.newOrchestrator().review(7, f.review({ round: 2 })), /paused/i);
  assert.equal(f.publishedReviews.length, 1);
});

test("local sync keeps drafts active, sends ready PRs to Review, and completes only merged work", async (t) => {
  await inTaskRepository(t, async ({ f }) => {
    Object.assign(f.pull, { merged: false, state: "open", draft: true });
    await f.orchestrator.sync(7);
    assert.equal(f.item.status, f.config.statuses.inProgress);
    f.pull.draft = false;
    await f.orchestrator.sync(7);
    assert.equal(f.item.status, f.config.statuses.review);
    f.pull.state = "closed";
    await f.orchestrator.sync(7);
    assert.notEqual(f.item.status, f.config.statuses.done);
    f.pull.merged = true;
    await f.orchestrator.sync(7);
    assert.equal(f.item.status, f.config.statuses.done);
  });
});

test("local sync rejects a same-repository merge outside the default branch before completion", async (t) => {
  await inTaskRepository(
    t,
    async ({ f, git, branch, head, worktree, scratch }) => {
      f.item.status = f.config.statuses.review;
      f.pull.base.ref = "main";

      await assert.rejects(() => f.orchestrator.sync(7), /default.branch/i);
      assert.equal(f.item.status, f.config.statuses.review);
      assert.equal((await f.orchestrator.ledger.load(1)).state.completedPR, undefined);
      assert.ok(existsSync(worktree));
      assert.ok(existsSync(scratch));
      assert.equal(git("rev-parse", `refs/heads/${branch}`), head);
    },
    { defaultBranch: "delivery" },
  );
});

test("local sync rejects a default-branch merge without a GitHub-recognized closing reference", async (t) => {
  await inTaskRepository(
    t,
    async ({ f, git, branch, head, worktree, scratch }) => {
      f.item.status = f.config.statuses.review;
      f.pull.body = "Example syntax: `Closes #1`";
      const moves = f.moves.length;
      const graphql = f.api.graphql.bind(f.api);
      let returnedReferences;
      f.api.graphql = async (...args) => {
        const result = await graphql(...args);
        returnedReferences = result.repository.pullRequest.closingIssuesReferences;
        return result;
      };

      await assert.rejects(
        () => f.orchestrator.sync(7),
        "a raw body match without a GitHub closing reference must not complete the claim",
      );
      assert.deepEqual(returnedReferences, { nodes: [], pageInfo: { hasNextPage: false } });
      assert.equal(f.moves.length, moves);
      assert.equal(f.item.status, f.config.statuses.review);
      assert.equal((await f.orchestrator.ledger.load(1)).state.completedPR, undefined);
      assert.equal(await readFile(join(worktree, "delivery.txt"), "utf8"), "delivered content");
      assert.equal(await readFile(join(scratch, "notes"), "utf8"), "completed task scratch");
      assert.equal(git("rev-parse", `refs/heads/${branch}`), head);
    },
    { closingIssueNodes: [] },
  );
});

test("local sync never completes unrelated or unclaimed issues", async () => {
  const f = createOrchestratorFixture();
  f.pull.merged = true;
  await assert.rejects(() => f.orchestrator.sync(7));
  assert.notEqual(f.item.status, f.config.statuses.done);
  f.pull.body = "No closing reference";
  await assert.rejects(() => f.orchestrator.sync(7));
  assert.notEqual(f.item.status, f.config.statuses.done);
});

test("local sync removes the completed squash-merged task and preserves active task artifacts", async (t) => {
  await inTaskRepository(t, async ({ f, git, cwd, branch, worktree, scratch, scratchRoot }) => {
    const active = resolve(worktree, "..", "issue-2");
    const activeScratch = join(scratchRoot, "issue-2");
    const shared = resolve(scratchRoot, "..", "operator-state");
    git("worktree", "add", "-b", "agent/issue-2", active, "main");
    await mkdir(activeScratch);
    await writeFile(join(activeScratch, "notes"), "active task scratch");
    await writeFile(shared, "shared operator data");
    const activeItem = await f.project.add({ number: 2 }, repo);
    await f.project.move(activeItem, f.config.statuses.review);

    const move = f.project.move.bind(f.project);
    f.project.move = async (item, status) => {
      assert.ok(existsSync(worktree), "task worktree must exist before Done");
      assert.ok(existsSync(scratch), "task scratch must exist before Done");
      await move(item, status);
    };
    const result = await f.orchestrator.sync(7);
    f.project.move = move;
    assert.equal(result.status, f.config.statuses.done);
    assert.equal((await f.orchestrator.ledger.load(1)).state.completedPR, 7);
    assert.equal(existsSync(worktree), false, "the completed task worktree is removed");
    assert.equal(git("branch", "--list", branch), "");
    assert.equal(existsSync(scratch), false);
    assert.equal(await readFile(join(cwd, "delivery.txt"), "utf8"), "delivered content");
    assert.equal(
      git("branch", "--list", "--format=%(refname:short)", "agent/issue-2"),
      "agent/issue-2",
    );
    assert.ok(existsSync(active));
    assert.equal(await readFile(join(activeScratch, "notes"), "utf8"), "active task scratch");
    assert.equal(await readFile(shared, "utf8"), "shared operator data");
    assert.equal(activeItem.status, f.config.statuses.review);
    assert.ok(result.cleanup?.removed?.length > 0, "sync reports removed artifacts");
    assert.deepEqual(result.cleanup.failures, []);

    const repeated = await f.orchestrator.sync(7);
    assert.equal(repeated.status, f.config.statuses.done);
    assert.deepEqual(repeated.cleanup?.removed, []);
    assert.deepEqual(repeated.cleanup?.failures, []);
  });
});

test("local sync removes only the completed issue's empty reservation directory", async (t) => {
  await inTaskRepository(t, async ({ f, cwd, scratch, scratchIdentity }) => {
    const directory = await SetupState.location(cwd);
    const store = new SetupState(directory, { version: 1, repo, apps: {} });
    const orchestrator = f.newOrchestrator(store);
    await store.acquire();
    try {
      const ownershipRecord = await store.issueArtifactPath(1, "issue-scratch-owners", true);
      await writeFile(ownershipRecord, JSON.stringify(scratchIdentity), { mode: 0o600 });
      const reservations = join(directory, "issue-reservations");
      const completedReservation = join(reservations, "issue-1");
      const otherReservation = join(reservations, "issue-2");
      await mkdir(completedReservation, { recursive: true, mode: 0o700 });
      await mkdir(otherReservation, { mode: 0o700 });

      const result = await orchestrator.sync(7);
      assert.equal(result.status, f.config.statuses.done);
      assert.deepEqual(result.cleanup.failures, []);
      assert.equal(existsSync(scratch), false);
      assert.ok((await stat(otherReservation)).isDirectory());
      assert.equal(existsSync(completedReservation), false, "the empty reservation is removed");

      const repeated = await orchestrator.sync(7);
      assert.equal(repeated.status, f.config.statuses.done);
      assert.deepEqual(repeated.cleanup.removed, []);
      assert.deepEqual(repeated.cleanup.failures, []);
      assert.equal(existsSync(completedReservation), false);
      assert.ok((await stat(otherReservation)).isDirectory());
    } finally {
      await store.release();
    }
  });
});

test("local claim prepares artifacts for the accepted issue", async () => {
  const prepared = [];
  const f = createOrchestratorFixture({
    store: {
      prepareIssueArtifacts(issue) {
        prepared.push(issue);
      },
    },
  });
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);

  assert.deepEqual(prepared, [1]);
});

test(
  "accepted commands can overlap for the same issue and retain cleanup protection until both exit",
  { timeout: 10_000 },
  async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "grait-reservation-test-")));
    const directory = join(home, "setup");
    const store = new SetupState(directory, { version: 1, repo, apps: {} });
    const children = [];
    t.after(async () => {
      for (const { child } of children) child.kill();
      await Promise.allSettled(children.map(({ closed }) => closed));
      await rm(home, { recursive: true, force: true });
    });

    async function startAcceptedCommand() {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
          const [setupStateUrl, directory, repo] = process.argv.slice(1);
          const { SetupState } = await import(setupStateUrl);
          const store = new SetupState(directory, { version: 1, repo, apps: {} });
          await store.acquire();
          let preparationError;
          try {
            await store.prepareIssueArtifacts(1);
          } catch (error) {
            preparationError = error.message;
          } finally {
            await store.release();
          }
          process.send({ preparationError });
          for await (const chunk of process.stdin) {
            // Stay active after releasing the setup lock until the test closes stdin.
          }
          process.disconnect();
        `,
          setupStateUrl.href,
          directory,
          repo,
        ],
        { cwd: home, env: { HOME: home }, stdio: ["pipe", "ignore", "inherit", "ipc"] },
      );
      const closed = once(child, "close");
      children.push({ child, closed });
      const [{ preparationError }] = await Promise.race([
        once(child, "message"),
        closed.then(([code, signal]) => {
          throw new Error(
            `Command stopped before reporting preparation (code ${code}, signal ${signal})`,
          );
        }),
      ]);
      async function finish() {
        child.stdin.end();
        const [code, signal] = await closed;
        if (code !== 0)
          throw new Error(`Command did not exit normally (code ${code}, signal ${signal})`);
      }
      if (preparationError !== undefined) await finish();
      return { preparationError, finish };
    }

    const worker = await startAcceptedCommand();
    assert.equal(worker.preparationError, undefined, "the worker prepares the accepted issue");
    assert.equal(await store.hasIssueReservation(1), true);
    const publisher = await startAcceptedCommand();
    assert.equal(
      publisher.preparationError,
      undefined,
      "the publisher can prepare the same accepted issue while the worker is active",
    );
    assert.equal(await store.hasIssueReservation(1), true);

    await worker.finish();
    assert.equal(
      await store.hasIssueReservation(1),
      true,
      "the publisher still protects the issue",
    );
    await publisher.finish();
    assert.equal(await store.hasIssueReservation(1), false);
  },
);

for (const handoff of ["TDD-exempt claim", "released exact-head TDD handoff"]) {
  test(`local sync waits for a task reservation to release after a ${handoff}`, async (t) => {
    await inTaskRepository(
      t,
      async ({ f, git, branch, head, worktree, scratch, reservations }) => {
        const orchestrator = f.newOrchestrator();
        if (handoff === "released exact-head TDD handoff") {
          const { state } = await f.orchestrator.ledger.load(1);
          seedState(f, 1, {
            ...state,
            tdd: {
              version: 1,
              issue: 1,
              branch,
              acceptanceDigest: state.claim.digest,
              phase: "review",
              owner: null,
              head,
              evidence: ["current-green"],
            },
          });
        }
        reservations.add(1);
        reservations.add(2);

        const blocked = await orchestrator.sync(7);
        assert.ok(existsSync(worktree), "a live issue reservation preserves the task worktree");
        assert.equal(git("rev-parse", `refs/heads/${branch}`), head);
        assert.equal(await readFile(join(scratch, "notes"), "utf8"), "completed task scratch");
        assert.deepEqual(blocked.cleanup?.removed, []);
        assert.match(blocked.cleanup.failures.join("\n"), /reserv|worker|active/i);

        reservations.delete(1);
        const retried = await orchestrator.sync(7);
        assert.equal(retried.status, f.config.statuses.done);
        assert.deepEqual(retried.cleanup?.failures, []);
        assert.equal(existsSync(worktree), false);
        assert.equal(git("branch", "--list", branch), "");
        assert.equal(existsSync(scratch), false);
      },
      { tddRequired: handoff === "released exact-head TDD handoff" },
    );
  });
}

test("local sync preserves a dirty completed worktree and reports the cleanup failure", async (t) => {
  await inTaskRepository(t, async ({ f, git, branch, head, worktree }) => {
    const untracked = join(worktree, "operator-notes");
    await writeFile(untracked, "uncommitted notes");

    const result = await f.orchestrator.sync(7);
    assert.equal(result.status, f.config.statuses.done);
    assert.equal((await f.orchestrator.ledger.load(1)).state.completedPR, 7);
    assert.equal(await readFile(untracked, "utf8"), "uncommitted notes");
    assert.equal(git("rev-parse", branch), head);
    assert.ok(result.cleanup?.failures?.length > 0, "sync reports the blocked cleanup");
  });
});

test("local sync leaves task artifacts in place when the Project cannot move to Done", async (t) => {
  await inTaskRepository(t, async ({ f, git, branch, head, worktree, scratch }) => {
    f.project.move = async () => {
      throw new Error("Project move failed");
    };
    await assert.rejects(() => f.orchestrator.sync(7), /Project move failed/);
    assert.ok(existsSync(worktree));
    assert.ok(existsSync(scratch));
    assert.equal(git("rev-parse", branch), head);
    assert.equal((await f.orchestrator.ledger.load(1)).state.completedPR, undefined);
  });
});

for (const state of ["open", "closed"]) {
  test(`local sync preserves task artifacts for an unmerged ${state} PR`, async (t) => {
    await inTaskRepository(t, async ({ f, git, branch, head, worktree, scratch }) => {
      Object.assign(f.pull, { merged: false, state });
      await f.orchestrator.sync(7);
      assert.notEqual(f.item.status, f.config.statuses.done);
      assert.ok(existsSync(worktree));
      assert.ok(existsSync(scratch));
      assert.equal(git("rev-parse", branch), head);
    });
  });
}

test("task artifact cleanup preserves a divergent local branch and its worktree", async (t) => {
  await inTaskRepository(t, async ({ git, cwd, branch, head, worktree }) => {
    git("-C", worktree, "commit", "--allow-empty", "-m", "Unmerged operator work");
    const divergent = git("rev-parse", branch);
    const report = await cleanupTaskArtifacts({ issue: 1, branch, head, cwd, repo });
    assert.equal(git("rev-parse", branch), divergent);
    assert.ok(existsSync(worktree));
    assert.ok(report.failures.length > 0, "cleanup reports the divergent branch");
  });
});

test("task artifact cleanup preserves a worktree outside its canonical path", async (t) => {
  await inTaskRepository(
    t,
    async ({ git, cwd, branch, head, worktree }) => {
      const report = await cleanupTaskArtifacts({ issue: 1, branch, head, cwd, repo });
      assert.equal(git("rev-parse", branch), head);
      assert.ok(existsSync(worktree));
      assert.ok(report.failures.length > 0, "cleanup reports the foreign worktree");
    },
    { foreignPath: true },
  );
});

test("task artifact cleanup preserves the exact branch ref during a detached bisect in another worktree", async (t) => {
  await inTaskRepository(t, async ({ git, cwd, branch, head, worktree }) => {
    const bisect = resolve(worktree, "..", "operator-bisect");
    git("worktree", "remove", worktree);
    git("worktree", "add", bisect, branch);
    git("-C", bisect, "bisect", "start", "HEAD", "HEAD~2");
    assert.match(git("worktree", "list", "--porcelain"), /^detached$/m);
    const ref = `refs/heads/${branch}`;

    const report = await cleanupTaskArtifacts({ issue: 1, branch, head, cwd, repo });

    assert.equal(git("for-each-ref", "--format=%(objectname)", ref), head);
    assert.match(report.failures.join("\n"), /bisect|branch.*(use|worktree|checked out)/i);
  });
});

test("task artifact cleanup preserves unregistered scratch data", async (t) => {
  await inTaskRepository(t, async ({ cwd, branch, head, scratch }) => {
    const report = await cleanupTaskArtifacts({ issue: 1, branch, head, cwd, repo });

    assert.ok(existsSync(scratch), "a canonical path alone does not establish scratch ownership");
    assert.equal(await readFile(join(scratch, "notes"), "utf8"), "completed task scratch");
    assert.match(report.failures.join("\n"), /unregistered|ownership|identity|not.*registered/i);
  });
});

test("task artifact cleanup preserves replacement scratch with a different directory identity", async (t) => {
  await inTaskRepository(t, async ({ cwd, branch, head, scratch, scratchIdentity }) => {
    await rename(scratch, `${scratch}-original`);
    await mkdir(scratch);
    await writeFile(join(scratch, "operator-notes"), "replacement directory");

    const report = await cleanupTaskArtifacts({
      issue: 1,
      branch,
      head,
      cwd,
      repo,
      scratchIdentity,
    });

    assert.ok(existsSync(scratch), "the registered identity does not match the replacement");
    assert.equal(await readFile(join(scratch, "operator-notes"), "utf8"), "replacement directory");
    assert.match(report.failures.join("\n"), /identity|ownership|changed|mismatch/i);
  });
});

test("task artifact cleanup preserves an independent Git checkout inside registered scratch", async (t) => {
  await inTaskRepository(t, async ({ git, cwd, branch, head, scratch, scratchIdentity }) => {
    const checkout = join(scratch, "independent");
    await mkdir(checkout);
    git("-C", checkout, "init", "--initial-branch=main");
    const notes = join(checkout, "operator-notes");
    await writeFile(notes, "independent checkout data");

    const report = await cleanupTaskArtifacts({
      issue: 1,
      branch,
      head,
      cwd,
      repo,
      scratchIdentity,
    });

    assert.ok(existsSync(join(checkout, ".git", "HEAD")), "embedded Git metadata is preserved");
    assert.equal(await readFile(notes, "utf8"), "independent checkout data");
    assert.match(report.failures.join("\n"), /checkout|git metadata|\.git/i);
  });
});

test("local admission checks current access rather than stale contributor association", async () => {
  const f = createOrchestratorFixture();
  f.issue.user.login = "outsider";
  f.issue.author_association = "COLLABORATOR";
  await assert.rejects(() => f.orchestrator.ready(1, f.assessment()));
  assert.equal(f.item.status, f.config.statuses.backlog);
  assert.equal(f.comments.size, 0);
  f.issue.labels.push({ name: f.config.labels.admitted });
  await f.orchestrator.ready(1, f.assessment());
  assert.equal(f.item.status, f.config.statuses.ready);
});

test("local review preserves the lifetime cap recorded by legacy history", async () => {
  const f = createOrchestratorFixture();
  seedState(f, 7, {
    history: Array.from({ length: 10 }, (_, index) => ({
      head: `${index}`.padStart(40, "0"),
      verdict: "REQUEST_CHANGES",
      blockers: [`finding-${index}`],
      fixAttempts: index,
      patch: `patch-${index}`,
    })),
  });
  await assert.rejects(() => f.orchestrator.review(7, f.review()));
  assert.equal(f.publishedReviews.length, 0);
  const g = createOrchestratorFixture();
  seedState(g, 7, {
    history: Array.from({ length: 9 }, (_, index) => ({
      head: `${index}`.padStart(40, "0"),
      verdict: "REQUEST_CHANGES",
      blockers: [`finding-${index}`],
      fixAttempts: index,
      patch: `patch-${index}`,
    })),
  });
  const decision = await g.orchestrator.review(7, g.review({ round: 10 }));
  assert.equal(decision.action, "human-merge");
  assert.equal(g.publishedReviews.length, 1);
});

test("legacy pending hosted operations require reconciliation before local claims or reviews", async () => {
  const f = createOrchestratorFixture();
  seedState(f, 7, { pending: { operation: "legacy-operation", kind: "review", head } });
  await assert.rejects(() => f.orchestrator.review(7, f.review()));
  assert.equal(f.publishedReviews.length, 0);
  const g = createOrchestratorFixture();
  g.item.status = g.config.statuses.ready;
  seedState(g, 1, {
    triagedDigest: issueDigest(g.issue),
    triage: g.assessment(),
    pending: { operation: "legacy-implementation", kind: "implement" },
  });
  await assert.rejects(() => g.orchestrator.claim(1));
  assert.equal(g.item.status, g.config.statuses.ready);
});

test("local review requires current-head Green whenever the linked claim has TDD evidence", async () => {
  const f = createOrchestratorFixture();
  seedState(f, 1, {
    claim: { issue: 1, branch: "agent/issue-1", digest: issueDigest(f.issue) },
    tdd: {
      version: 1,
      issue: 1,
      phase: "review",
      owner: null,
      head: "b".repeat(40),
      evidence: ["previous-green"],
    },
  });
  await assert.rejects(() => f.orchestrator.review(7, f.review()));
  assert.equal(f.publishedReviews.length, 0);
  const g = createOrchestratorFixture();
  seedState(g, 1, {
    claim: { issue: 1, branch: "agent/issue-1", digest: issueDigest(g.issue) },
    tdd: {
      version: 1,
      issue: 1,
      phase: "review",
      owner: null,
      head,
      evidence: ["current-green"],
    },
  });
  assert.equal((await g.orchestrator.review(7, g.review())).action, "human-merge");
});

test("local sync cannot move a paused linked issue", async () => {
  for (const pauseKind of ["ledger", "label"]) {
    const f = createOrchestratorFixture();
    f.item.status = f.config.statuses.review;
    f.pull.draft = true;
    seedState(f, 1, {
      claim: { issue: 1, branch: "agent/issue-1", digest: issueDigest(f.issue) },
      ...(pauseKind === "ledger" ? { paused: true } : {}),
    });
    if (pauseKind === "label") f.issue.labels.push({ name: f.config.labels.paused });
    await assert.rejects(() => f.orchestrator.sync(7));
    assert.equal(f.item.status, f.config.statuses.review);
    assert.equal(f.moves.length, 0);
  }
});

test("converting a reviewed PR to draft must acquire capacity before returning In Progress", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  await f.orchestrator.sync(7);
  assert.equal(f.item.status, f.config.statuses.review);
  f.project.items.push(
    ...Array.from({ length: 5 }, (_, index) => ({
      id: `busy-${index}`,
      status: f.config.statuses.inProgress,
      content: {
        __typename: "Issue",
        number: index + 30,
        repository: { nameWithOwner: "other/repo" },
      },
    })),
  );
  f.pull.draft = true;
  await assert.rejects(() => f.orchestrator.sync(7));
  assert.equal(f.item.status, f.config.statuses.review);
  f.project.items.pop();
  await f.orchestrator.sync(7);
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("an approval at the current head frees a story slot even with unresolved findings", async () => {
  for (const unresolvedCount of [0, 2]) {
    const f = createOrchestratorFixture();
    await f.orchestrator.ready(1, f.assessment());
    addInProgressStories(f, 4);
    const { item } = addReviewStory(f, {
      reviews: [reviewDecision("APPROVED", unresolvedCount === 0 ? 1 : 2)],
      findings: Array.from({ length: unresolvedCount }, (_, index) => ({
        id: index + 1,
        body: `Unresolved finding ${index + 1}`,
      })),
    });
    const claim = await f.orchestrator.claim(1).catch((error) => error.message);
    assert.equal(claim.issue, 1, `Expected claim with ${unresolvedCount} open findings: ${claim}`);
    assert.equal(item.status, f.config.statuses.review);
    assert.equal(f.item.status, f.config.statuses.inProgress);
  }
});

test("a pending, unverifiable, or rejected review reserves one slot without leaving Review", async () => {
  const cases = [
    ["first approval pending", { reviews: [reviewDecision("COMMENTED", 1)] }],
    ["pull request missing", { includePull: false }],
    ["review listing unavailable", { reviews: new Error("Review listing unavailable") }],
    [
      "request for changes despite approval",
      {
        reviews: [
          reviewDecision("APPROVED", 1),
          reviewDecision("CHANGES_REQUESTED", 2, { body: "P1 first finding\nP1 second finding" }),
        ],
        findings: [{ id: 1 }, { id: 2 }, { id: 3 }],
      },
    ],
  ];
  for (const [name, review] of cases) {
    for (const busyCount of [3, 4]) {
      const f = createOrchestratorFixture();
      await f.orchestrator.ready(1, f.assessment());
      addInProgressStories(f, busyCount);
      const { item } = addReviewStory(f, review);
      const before = f.requests.length;
      if (busyCount === 3) {
        const claim = await f.orchestrator.claim(1).catch((error) => error.message);
        assert.equal(claim.issue, 1, `Expected one Review reservation for ${name}: ${claim}`);
        assert.equal(f.item.status, f.config.statuses.inProgress);
      } else {
        await assert.rejects(() => f.orchestrator.claim(1), undefined, name);
        assert.equal(f.item.status, f.config.statuses.ready);
        assert.ok(
          !f.requests.slice(before).some(({ method }) => ["POST", "PATCH", "PUT"].includes(method)),
          "A full Project must reject before recording claim intent or moving the Project item",
        );
      }
      assert.equal(item.status, f.config.statuses.review);
    }
  }
});

test("an unreadable or draft Project story reserves one slot", async () => {
  for (const content of [null, { __typename: "DraftIssue", title: "Draft awaiting review" }]) {
    for (const busyCount of [3, 4]) {
      const f = createOrchestratorFixture();
      await f.orchestrator.ready(1, f.assessment());
      addInProgressStories(f, busyCount);
      f.project.items.push({ id: "review-story", status: f.config.statuses.review, content });
      if (busyCount === 3) {
        const claim = await f.orchestrator.claim(1).catch((error) => error.message);
        assert.equal(claim.issue, 1, `Expected an unverified story to occupy one slot: ${claim}`);
      } else {
        await assert.rejects(() => f.orchestrator.claim(1));
        assert.equal(f.item.status, f.config.statuses.ready);
      }
    }
  }
});

test("a fresh push invalidates earlier approval and the next claim reads the new verdict", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  addInProgressStories(f, 4);
  const newHead = "b".repeat(40);
  const { evidence, item } = addReviewStory(f, {
    currentHead: newHead,
    reviews: [reviewDecision("APPROVED", 1)],
  });
  await assert.rejects(() => f.orchestrator.claim(1));
  assert.equal(f.item.status, f.config.statuses.ready);
  evidence.reviews.push(reviewDecision("APPROVED", 1, { id: 2, commit: newHead }));
  const claim = await f.orchestrator.claim(1).catch((error) => error.message);
  assert.equal(claim.issue, 1, `Expected claim to see approval on the new head: ${claim}`);
  assert.equal(item.status, f.config.statuses.review);
});

test("the latest decisive review from each reviewer takes effect at the current head", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  addInProgressStories(f, 4);
  addReviewStory(f, {
    reviews: [
      reviewDecision("CHANGES_REQUESTED", 1),
      reviewDecision("APPROVED", 1, { id: 2 }),
      reviewDecision("COMMENTED", 1, { id: 3 }),
      reviewDecision("DISMISSED", 2, { id: 4 }),
      reviewDecision("CHANGES_REQUESTED", 3, { id: 5, commit: "b".repeat(40) }),
    ],
  });
  const claim = await f.orchestrator.claim(1).catch((error) => error.message);
  assert.equal(claim.issue, 1, `Expected current effective approval to free capacity: ${claim}`);
});

test("claim counts one Review story once at the five-story boundary", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  addInProgressStories(f, 3);
  const { item } = addReviewStory(f);
  f.project.items.push({ ...item, id: "duplicate-review-story" });
  const claim = await f.orchestrator.claim(1).catch((error) => error.message);
  assert.equal(claim.issue, 1, `Expected one reservation for the duplicate story: ${claim}`);
  assert.equal(item.status, f.config.statuses.review);
});

test("archived Review stories and explicit PR items do not block a new story claim", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  f.project.items.push(
    {
      id: "archived-review",
      status: f.config.statuses.review,
      isArchived: true,
      content: { __typename: "Issue", number: 9 },
    },
    {
      id: "pr-review",
      status: f.config.statuses.review,
      content: { __typename: "PullRequest", number: 7 },
    },
  );
  assert.ok(await f.orchestrator.claim(1));
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("accepted claims resume during Review work without starting another story", async () => {
  for (const ownStatus of ["inProgress", "review"]) {
    const f = createOrchestratorFixture();
    await f.orchestrator.ready(1, f.assessment());
    const accepted = await f.orchestrator.claim(1);
    f.item.status = f.config.statuses[ownStatus];
    f.project.items.push({
      id: "another-review",
      status: f.config.statuses.review,
      content: { __typename: "Issue", number: 9, repository: { nameWithOwner: "another/repo" } },
    });
    const moves = f.moves.length;
    assert.deepEqual(await f.orchestrator.claim(1), accepted);
    assert.equal(f.moves.length, moves);
    assert.equal(f.item.status, f.config.statuses[ownStatus]);
  }
});

test("review recovery refreshes an approved PR after it merges the trusted base", async (t) => {
  const f = await createReviewRecoveryFixture(t, "merge");
  const result = await f.resume();
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
  assert.equal(result.round, 2);
  assert.ok(result.assignment);
  assert.ok(
    f.verification.some(
      ({ phase, head, baseline }) =>
        phase === "green" && head === f.candidate && baseline === f.previousTdd.redHead,
    ),
  );
  const state = await f.ledger(1);
  assert.equal(state.tdd.head, f.candidate);
  assert.equal(state.tdd.redHead, f.previousTdd.redHead);
  assert.deepEqual(
    state.tdd.evidence.slice(0, f.previousTdd.evidence.length),
    f.previousTdd.evidence,
  );
  assert.deepEqual(state.claim, f.claim);
  assert.deepEqual((await f.ledger(7)).reviews, [f.priorReview]);
  assert.equal(f.item.status, f.config.statuses.review);
  assert.deepEqual(f.moves, []);
});

test("review recovery accepts a clean fixture merge with a separate source conflict", async (t) => {
  const f = await createReviewRecoveryFixture(t, "fixture-merge-clean");
  f.check("queued", null);
  await assert.doesNotReject(async () => {
    const waiting = await f.resume();
    assert.equal(waiting.action, "wait-ci");
    assert.equal(waiting.head, f.candidate);
  });
  const state = await f.ledger(1);
  assert.deepEqual(state.claim, f.claim);
  assert.equal(state.tdd.head, f.candidate);
  assert.equal(state.tdd.redHead, f.previousTdd.redHead);
  assert.deepEqual(
    state.tdd.evidence.slice(0, f.previousTdd.evidence.length),
    f.previousTdd.evidence,
  );
  assert.equal(f.verification.length, 1);
  assert.equal(f.verification[0].head, f.candidate);
  assert.equal(f.verification[0].phase, "green");
  assert.deepEqual((await f.ledger(7)).reviews, [f.priorReview]);
  assert.equal(f.publishedReviews.length, 1);
  assert.equal(f.item.status, f.config.statuses.review);
  assert.deepEqual(f.moves, []);

  f.check("completed", "success");
  const result = await f.resume();
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
  assert.equal(result.round, 2);
  assert.equal((await f.resume()).assignment, result.assignment);
  assert.equal(f.publishedReviews.length, 1);
  const review = f.review({ round: 2, assignment: result.assignment });
  await f.newOrchestrator().review(7, review);
  assert.equal(f.publishedReviews.length, 2);
  assert.equal(f.publishedReviews[0].commit_id, f.previousTdd.head);
  assert.equal(f.publishedReviews[1].commit_id, f.candidate);
});

test("review recovery accepts a clean fixture merge with a separate gitlink conflict", async (t) => {
  const f = await createReviewRecoveryFixture(t, "fixture-merge-gitlink");
  await assert.doesNotReject(async () => {
    const result = await f.resume();
    assert.equal(result.action, "review");
    assert.equal(result.head, f.candidate);
  });
  assert.equal((await f.ledger(1)).tdd.head, f.candidate);
});

test("review recovery accepts a test fixture conflict resolved by keeping the PR version", async (t) => {
  const f = await createReviewRecoveryFixture(t, "fixture-merge-conflict");
  const result = await f.resume().catch((error) => ({ error }));
  assert.equal(result.action, "review", result.error?.message);
  assert.equal(result.head, f.candidate);
  assert.ok(
    f.verification.some(({ phase, head }) => phase === "green" && head === f.candidate),
    "Green runs on the merged head",
  );
  const state = await f.ledger(1);
  assert.equal(state.tdd.head, f.candidate);
  assert.equal(state.tdd.redHead, f.previousTdd.redHead);
});

test("review recovery blocks a protected-path conflict even if the PR version is kept", async (t) => {
  const f = await createReviewRecoveryFixture(t, "protected-merge-conflict");
  const refusal = await f.resume().then(
    () => assert.fail("Recovery must refuse a protected-path conflict"),
    (error) => error.message,
  );
  assert.match(refusal, /config\/outcome-fixture\.mjs/);
  assert.equal(f.verification.length, 0);
  assert.deepEqual((await f.ledger(1)).tdd, f.previousTdd);
});

test("review recovery blocks candidate merge rules that hide a protected-path conflict", async (t) => {
  const f = await createReviewRecoveryFixture(t, "protected-merge-attributes");
  const refusal = await f.resume().then(
    () => assert.fail("Recovery must refuse a hidden protected-path conflict"),
    (error) => error.message,
  );
  assert.match(refusal, /config\/outcome-fixture\.mjs/);
  assert.equal(f.verification.length, 0);
  assert.deepEqual((await f.ledger(1)).tdd, f.previousTdd);
});

for (const [update, edit] of [
  ["tests", "an edit to an existing accepted test"],
  ["transient-test-edit", "a test edit that is reverted before the candidate"],
])
  test(`review recovery accepts ${edit} when every accepted test passes`, async (t) => {
    const f = await createReviewRecoveryFixture(t, update);
    const result = await f.resume().catch((error) => ({ error }));
    assert.equal(result.action, "review", result.error?.message);
    assert.equal(result.head, f.candidate);
    assert.ok(
      f.verification.some(
        ({ phase, head, expectedFailures }) =>
          phase === "green" &&
          head === f.candidate &&
          JSON.stringify(expectedFailures) === JSON.stringify(f.previousTdd.expectedFailures),
      ),
      "Green runs every Red ID on the candidate",
    );
    const state = await f.ledger(1);
    assert.equal(state.tdd.head, f.candidate);
    assert.equal(state.tdd.redHead, f.previousTdd.redHead);
  });

test("review recovery blocks a protected fixture edit after a clean merge", async (t) => {
  const f = await createReviewRecoveryFixture(t, "fixture-merge-later-edit");
  await assert.rejects(f.resume, /test|fixture|handoff/i);
  assert.equal(f.verification.length, 0);
  assert.deepEqual((await f.ledger(1)).tdd, f.previousTdd);
});

test("review recovery blocks a merge with multiple upstream parents", async (t) => {
  const f = await createReviewRecoveryFixture(t, "octopus");
  await assert.rejects(f.resume, /parent|ambiguous/i);
  assert.equal(f.verification.length, 0);
  assert.deepEqual((await f.ledger(1)).tdd, f.previousTdd);
});

test("review recovery runs accepted tests on an in-scope documentation follow-up and publishes once", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const result = await f.resume();
  assert.equal(result.action, "review");
  assert.ok(
    f.verification.some(
      ({ phase, head, testFiles }) =>
        phase === "green" && head === f.candidate && testFiles?.includes(recoveryTestFile),
    ),
  );
  assert.equal((await f.resume()).action, "already-assigned");
  const review = f.review({ round: 2, assignment: result.assignment });
  const publicDecision = await f.newOrchestrator().review(7, review);
  assert.equal(publicDecision.action, "human-merge");
  assert.equal(f.publishedReviews.length, 2);
  assert.equal(f.publishedReviews[1].commit_id, f.candidate);
  const reviewStatuses = f.requests.filter(
    ({ path, body }) =>
      path.endsWith(`/statuses/${f.candidate}`) && body.context === "Agent review",
  );
  assert.deepEqual(
    reviewStatuses.map(({ body }) => body.state),
    ["success"],
  );
  await assert.rejects(() => f.newOrchestrator().review(7, review));
  assert.equal(f.publishedReviews.length, 2);
});

test("review recovery blocks revised acceptance tests and unsafe candidate history or scope", async (t) => {
  for (const [update, explanation] of [
    ["new-test", /test|handoff/i],
    ["fixture-merge-mode", /test|fixture|handoff/i],
    ["untrusted-merge", /trust|ancestr/i],
    ["diverged", /ancestr|diverg|descend|rewrite|merge.base/i],
    ["scope", /scope|protect|path/i],
  ]) {
    const f = await createReviewRecoveryFixture(t, update);
    // Distinguish a missing feature from an actual recovery blocker.
    assert.equal(typeof f.orchestrator.resumeReview, "function");
    await assert.rejects(f.resume, explanation, update);
    const state = await f.ledger(1);
    assert.deepEqual(state.tdd, f.previousTdd);
    assert.deepEqual(state.claim, f.claim);
    assert.deepEqual((await f.ledger(7)).reviews, [f.priorReview]);
    assert.equal(f.item.status, f.config.statuses.review);
    assert.equal(f.verification.length, 0);
  }
});

test("review recovery waits for passing CI on the exact candidate before assigning a reviewer", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  for (const [status, conclusion] of [
    ["queued", null],
    ["completed", "failure"],
  ]) {
    f.check(status, conclusion);
    const result = await f.resume();
    assert.equal(result.action, "wait-ci");
    assert.equal(result.head, f.candidate);
    assert.equal(f.publishedReviews.length, 1);
  }
  f.check("completed", "success");
  const result = await f.resume();
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
  assert.equal((await f.resume()).action, "already-assigned");
});

test("review recovery preserves earlier evidence if the PR advances during verification", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  assert.equal(typeof f.orchestrator.resumeReview, "function");
  const concurrentVerification = async (options) => {
    const report = await verifyCommits(options);
    if (options.head === f.candidate) await f.push();
    return report;
  };
  await assert.rejects(() => f.resume(concurrentVerification), /head|changed|revision/i);
  assert.notEqual(f.pull.head.sha, f.candidate);
  assert.deepEqual((await f.ledger(1)).tdd, f.previousTdd);
  assert.deepEqual((await f.ledger(7)).reviews, [f.priorReview]);
  assert.equal(f.publishedReviews.length, 1);
  assert.deepEqual(f.moves, []);
});

test("review recovery rejects review publication after the assigned head advances", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const result = await f.resume();
  assert.equal(result.action, "review");
  await f.push();
  const review = f.review({ head: f.candidate, round: 2, assignment: result.assignment });
  await assert.rejects(() => f.newOrchestrator().review(7, review), /head|changed|revision/i);
  assert.equal(f.publishedReviews.length, 1);
  assert.ok(
    !f.requests.some(({ path, method }) => method === "POST" && path.includes("/statuses/")),
  );
});

test("review recovery completes an interrupted status after the trusted base advances with the same comparison", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const result = await f.resume();
  assert.equal(result.action, "review");

  const statusPath = `repos/${repo}/statuses/${f.candidate}`;
  const existingStatusesPath = `repos/${repo}/commits/${f.candidate}/statuses`;
  const committedStatuses = [];
  const request = f.api.request;
  const list = f.api.list.bind(f.api);
  let interrupt = true;
  f.api.request = async (path, options) => {
    if (path === statusPath && options?.method === "POST") {
      if (interrupt) throw new Error("Simulated interruption before the status reached GitHub");
      const response = await request(path, options);
      committedStatuses.unshift({ ...options.body, creator: { id: 10101 } });
      return response;
    }
    return request(path, options);
  };
  f.api.list = async (path, key) =>
    path === existingStatusesPath ? committedStatuses : list(path, key);
  const review = f.review({ round: 2, assignment: result.assignment });
  await assert.rejects(() => f.newOrchestrator().review(7, review), /simulated interruption/i);
  assert.equal(f.publishedReviews.filter(({ commit_id }) => commit_id === f.candidate).length, 1);
  assert.equal(committedStatuses.length, 0);

  const previousBase = f.pull.base.sha;
  const reviewedComparison = f.comparison();
  await f.advanceBase();
  assert.notEqual(f.pull.base.sha, previousBase);
  assert.equal(f.pull.head.sha, f.candidate);
  assert.equal(f.comparison(), reviewedComparison);
  interrupt = false;

  const statusRetry = await f.resume().catch((error) => ({ error: error.message }));
  assert.equal(statusRetry.action, "human-merge", statusRetry.error);
  assert.equal((await f.resume()).action, "already-reviewed");
  assert.equal(f.publishedReviews.filter(({ commit_id }) => commit_id === f.candidate).length, 1);
  assert.deepEqual(
    committedStatuses.map(({ context, state }) => ({ context, state })),
    [{ context: "Agent review", state: "success" }],
  );
});

test("review recovery releases an unused reservation when newer CI starts during its write", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const reservationPath = `repos/${repo}/issues/comments/${f.comments.get(7)[0].id}`;
  const request = f.api.request;
  let rerunStarted = false;
  f.api.request = async (path, options) => {
    const response = await request(path, options);
    if (!rerunStarted && path === reservationPath && options?.method === "PATCH") {
      const runs = f.checkRuns.get(f.candidate);
      runs.unshift({ ...runs[0], id: runs[0].id + 1, status: "queued", conclusion: null });
      rerunStarted = true;
    }
    return response;
  };

  const waiting = await f.resume();
  assert.equal(rerunStarted, true);
  assert.equal(waiting.action, "wait-ci");
  assert.equal(waiting.head, f.candidate);
  assert.equal(f.publishedReviews.length, 1);
  assert.equal((await f.resume()).action, "wait-ci");
  Object.assign(f.checkRuns.get(f.candidate)[0], { status: "completed", conclusion: "success" });
  const result = await f.resume();
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
  assert.equal(result.round, 2);
});

test("review recovery status detects an approved exempt claim whose PR head advances", async () => {
  const f = createOrchestratorFixture();
  const exemption = { required: false, reason: "The accepted change contains documentation only" };
  await f.orchestrator.ready(1, f.assessment({ tdd: exemption }));
  await f.orchestrator.claim(1);
  await f.orchestrator.sync(7);
  await f.orchestrator.review(7, f.review());
  f.openClaimPulls.push(f.pull);
  assert.equal((await f.newOrchestrator().reviewRecoveries()).has(1), false);

  const newer = "b".repeat(40);
  f.pull.head.sha = newer;
  const recovery = (await f.newOrchestrator().reviewRecoveries()).get(1);
  assert.ok(recovery, "An accepted exemption still needs a fresh review when the PR head changes");
  assert.equal(recovery.pr, 7);
  assert.equal(recovery.head, newer);
  assert.equal(recovery.reviewedHead, head);
  if (recovery.action === "blocked") assert.match(recovery.reason, /exempt/i);
});

test("a PR updated with trusted workflow and dependency manifest changes recovers with fresh Green and publishes once", async (t) => {
  const f = await createReviewRecoveryFixture(t, "update-branch");
  assert.notEqual(f.candidate, f.previousHead);
  const parents = execFileSync("git", ["rev-list", "--parents", "-n", "1", f.candidate], {
    cwd: f.root,
    encoding: "utf8",
  })
    .trim()
    .split(" ");
  assert.equal(parents.length, 3, "The candidate is a two-parent merge commit");
  assert.equal(parents[1], f.previousHead);
  await assert.rejects(
    () =>
      f.newOrchestrator().review(7, f.review({ head: f.candidate, round: 2 }), {
        root: f.root,
        git: f.git,
      }),
    /resume-review/,
  );
  assert.equal(f.publishedReviews.length, 1);

  const result = await f.resume();
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
  assert.equal(result.round, 2);
  assert.ok(result.assignment);
  assert.equal(f.verification.length, 1);
  assert.equal(f.verification[0].phase, "green");
  assert.equal(f.verification[0].head, f.candidate);
  const state = await f.ledger(1);
  assert.equal(state.tdd.head, f.candidate);
  assert.deepEqual(
    state.tdd.evidence.slice(0, f.previousTdd.evidence.length),
    f.previousTdd.evidence,
  );
  assert.equal(f.publishedReviews.length, 1, "No earlier approval is carried forward");

  const review = f.review({ round: 2, assignment: result.assignment });
  await f.newOrchestrator().review(7, review);
  assert.equal(f.publishedReviews.length, 2);
  assert.equal(f.publishedReviews[1].commit_id, f.candidate);
  const statuses = f.requests.filter(
    ({ path, body }) =>
      path.endsWith(`/statuses/${f.candidate}`) && body?.context === "Agent review",
  );
  assert.deepEqual(
    statuses.map(({ body }) => body.state),
    ["success"],
  );
  assert.ok(
    !f.requests.some(
      ({ path, method }) => method === "POST" && path.includes(`/statuses/${f.previousHead}`),
    ),
  );
});

test("review refuses unrecovered Green from an ancestor head and points to resume-review", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const refusal = await f
    .newOrchestrator()
    .review(7, f.review({ head: f.candidate, round: 2 }), { root: f.root, git: f.git })
    .then(
      () => assert.fail("Review must refuse stale Green evidence"),
      (error) => error.message,
    );
  assert.ok(refusal.includes("grait orchestrator resume-review --pr 7"), refusal);
  assert.ok(refusal.includes(f.previousHead), refusal);
  assert.equal(f.publishedReviews.length, 1);
});

test("review keeps reconciliation guidance and omits resume-review when recorded Green is not an ancestor", async (t) => {
  const f = await createReviewRecoveryFixture(t, "diverged");
  const refusal = await f
    .newOrchestrator()
    .review(7, f.review({ head: f.candidate, round: 2 }), { root: f.root, git: f.git })
    .then(
      () => assert.fail("Review must refuse stale Green evidence"),
      (error) => error.message,
    );
  assert.match(refusal, /Current-head Green evidence is required/);
  assert.doesNotMatch(refusal, /resume-review/);
  assert.equal(f.publishedReviews.length, 1);
});

test("review recovery refuses a local default branch that differs from the remote", async (t) => {
  for (const mode of ["behind", "diverged"]) {
    const f = await createReviewRecoveryFixture(t, "docs");
    const { git, localTip, remoteTip } = await remoteDefaultBranch(t, f, mode);
    assert.notEqual(localTip, remoteTip);
    const refusal = await f
      .newOrchestrator()
      .resumeReview(7, { root: f.root, git, verify: verifyCommits })
      .then(
        () => assert.fail(`Recovery must refuse a ${mode} default branch`),
        (error) => error.message,
      );
    assert.ok(refusal.includes(localTip), `${mode}: local SHA in ${refusal}`);
    assert.ok(refusal.includes(remoteTip), `${mode}: remote SHA in ${refusal}`);
    assert.match(refusal, /\bgit (fetch|pull|merge)\b/, mode);
    assert.deepEqual((await f.ledger(1)).tdd, f.previousTdd, mode);
    assert.equal(f.publishedReviews.length, 1, mode);
  }
});

test("review recovery proceeds when the local default branch matches the remote", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const { git } = await remoteDefaultBranch(t, f, "equal");
  const result = await f
    .newOrchestrator()
    .resumeReview(7, { root: f.root, git, verify: verifyCommits });
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
});

for (const [mode, description] of [
  ["behind", "is behind"],
  ["diverged", "has diverged from"],
]) {
  test(`ordinary review refuses before any write when the local default branch ${description} the remote`, async (t) => {
    const f = createOrchestratorFixture();
    const { root, git, localTip, remoteTip } = await coordinatorCheckout(t, mode);
    assert.notEqual(localTip, remoteTip);
    const refusal = await f
      .newOrchestrator()
      .review(7, f.review(), { root, git })
      .then(
        () => "",
        (error) => error.message,
      );
    assert.ok(refusal, "Review must refuse an outdated default branch");
    assert.ok(refusal.includes(localTip), `local SHA in ${refusal}`);
    assert.ok(refusal.includes(remoteTip), `remote SHA in ${refusal}`);
    assert.equal(f.publishedReviews.length, 0);
    assert.equal(f.comments.size, 0, "No ledger state is recorded");
    assert.ok(!f.requests.some(({ method }) => method && method !== "GET"));
  });
}

test("ordinary review publishes when the local default branch matches the remote", async (t) => {
  const f = createOrchestratorFixture();
  const { root, git } = await coordinatorCheckout(t, "equal");
  await f.newOrchestrator().review(7, f.review(), { root, git });
  assert.equal(f.publishedReviews.length, 1);
});

test("review recovery checks the default branch with the writer token so private adopters can fetch", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  f.api.token = "synthetic-writer-token";
  const fetches = [];
  const git = (program, args, options) => {
    // A private repository answers only the token-scoped credential helper.
    if (args.includes("fetch") && args.includes(`https://github.com/${repo}.git`)) {
      fetches.push(args);
      const reset = args.indexOf("credential.helper=");
      const helper = args.indexOf("credential.helper=!gh auth git-credential");
      const authorized =
        reset !== -1 &&
        helper > reset &&
        helper < args.indexOf("fetch") &&
        options?.env?.GH_TOKEN === f.api.token;
      if (!authorized)
        return Promise.reject(new Error("Synthetic private repository: auth failed"));
    }
    return f.git(program, args, options);
  };
  const outcome = await f
    .newOrchestrator()
    .resumeReview(7, { root: f.root, git, verify: verifyCommits })
    .then(
      (result) => result.action,
      () => "refused",
    );
  assert.ok(fetches.length, "The remote default branch is fetched");
  assert.equal(outcome, "review");
  assert.ok(
    !fetches.flat().some((arg) => arg.includes(f.api.token)),
    "The token stays out of argv",
  );
});

for (const [phase, owner] of [
  ["implementation", "implementer"],
  ["tests", "tester"],
]) {
  test(`review omits resume-review guidance while the recorded ${owner} handoff is unfinished`, async (t) => {
    const f = await createReviewRecoveryFixture(t, "docs");
    const state = await f.ledger(1);
    seedState(f, 1, { ...state, tdd: { ...state.tdd, phase, owner } });
    const refusal = await f
      .newOrchestrator()
      .review(7, f.review({ head: f.candidate, round: 2 }), { root: f.root, git: f.git })
      .then(
        () => "",
        (error) => error.message,
      );
    assert.match(refusal, /Current-head Green evidence is required/);
    assert.doesNotMatch(refusal, /resume-review/);
    assert.doesNotMatch(refusal, /recorded Green [a-f0-9]{40}/);
    assert.equal(f.publishedReviews.length, 1);
  });
}
