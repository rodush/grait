import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { issueDigest } from "../scripts/lib/policy.mjs";
import { createHandoff, handoffToImplementer } from "../scripts/lib/tdd.mjs";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const baseConfig = JSON.parse(await readFile(join(sourceRoot, "workflow.config.json"), "utf8"));
const issue = {
  number: 42,
  title: "Preserve delivery acknowledgements",
  body: "## Acceptance criteria\n\n- A retried delivery returns the original acknowledgement.",
  state: "open",
  user: { login: "operator" },
  labels: [],
};
const repo = "acme/service";
const acceptanceDigest = issueDigest(issue);
const branch = `agent/issue-${issue.number}`;
const testPath = "acceptance/**";
const implementationPath = "delivery/**";
const unrelatedPath = "examples/**";
const expectedFailures = ["acceptance/delivery.test.mjs::retries preserve acknowledgements"];
const privateFixturePath = "acceptance/private-fixture.test.mjs";
const unrelatedComment = "Unrelated issue conversation from another worker";

async function workerFixture(t, acceptedIssue = issue) {
  const acceptanceDigest = issueDigest(acceptedIssue);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "grait-worker-handoff-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const coordinator = join(directory, "coordinator");
  const worktree = join(directory, "issue-worktree");
  const bin = join(directory, "bin");
  await Promise.all([mkdir(coordinator), mkdir(bin)]);
  const env = {
    PATH: [bin, process.env.PATH].join(delimiter),
    HOME: directory,
    TMPDIR: directory,
    // Refuse every non-local Git transport: the CLI under test must never consult a live remote.
    GIT_ALLOW_PROTOCOL: "file",
    GH_TOKEN: "test-writer-credential",
    OPENAI_API_KEY: "test-provider-credential",
  };
  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(coordinator, "init", "--initial-branch=main");
  git(coordinator, "config", "user.email", "operator@example.invalid");
  git(coordinator, "config", "user.name", "Operator");
  // Declare the fixture's own controller so the CLI freshness gate never targets the source repository.
  await writeFile(
    join(coordinator, "workflow.config.json"),
    JSON.stringify({ controllerRepository: repo }),
  );
  git(coordinator, "add", "workflow.config.json");
  git(coordinator, "commit", "-m", "Accepted baseline");
  git(coordinator, "worktree", "add", "-b", branch, worktree);
  const baseline = git(worktree, "rev-parse", "HEAD");
  let accepted = createHandoff({
    issue: issue.number,
    branch,
    head: baseline,
    baseline,
    acceptanceDigest,
  });

  function advance() {
    git(worktree, "commit", "--allow-empty", "-m", "New candidate");
    return git(worktree, "rev-parse", "HEAD");
  }

  function acceptRed() {
    const head = advance();
    accepted = { ...accepted, head, expectedFailures };
    accepted = handoffToImplementer(
      accepted,
      {
        issue: issue.number,
        acceptanceDigest,
        head,
        baseline,
        phase: "red",
        baselinePassed: true,
        passed: [],
        failed: expectedFailures.map((id) => ({ id, kind: "assertion" })),
        testFiles: [privateFixturePath],
      },
      expectedFailures,
    );
    return accepted;
  }

  const capture = join(directory, "harness.jsonl");
  await writeFile(
    join(bin, "codex"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const location = args.join("\\n").match(/^(?:Accepted )?issue snapshot(?: path)?:[ \\t]*(.+)$/im)?.[1]?.trim();
const snapshot = location && (() => {
  const path = location.startsWith('"') ? JSON.parse(location) : location;
  return { path, mode: fs.statSync(path).mode, issue: JSON.parse(fs.readFileSync(path, "utf8")) };
})();
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  snapshot,
  hasExplicitCredentials: Boolean(process.env.GH_TOKEN || process.env.OPENAI_API_KEY),
}) + "\\n");
if (args.join(" ") === "login status") console.log("Logged in using ChatGPT");
`,
    { mode: 0o700 },
  );

  const config = {
    ...baseConfig,
    controllerRepository: repo,
    humanOperators: ["operator"],
    engine: "codex",
    allowedWritePaths: [testPath, implementationPath, unrelatedPath],
    protectedPaths: [],
    roleProfiles: {
      codex: {
        test: { model: "fixture-test", reasoning: "low" },
        implement: { model: "fixture-implement", reasoning: "medium" },
        fix: { model: "fixture-fix", reasoning: "high" },
      },
    },
    tdd: {
      testPaths: [testPath],
      implementationPaths: [implementationPath],
      profiles: { tester: {}, implementer: {} },
      runner: { command: ["node", "{nodeAdapter}", "{testFiles}"] },
    },
  };
  const contextHook = join(directory, "context.mjs");
  const contextPath = join(directory, "workflow-context.json");
  // Replace only the live GitHub/context boundary. The fresh CLI, Git worktree,
  // authenticated ledger parsing, role selection and native command path are real.
  await writeFile(
    contextHook,
    `import { registerHooks } from "node:module";
const stub = \`
import { readFile } from "node:fs/promises";
const { config, repo, issue, comments } = JSON.parse(await readFile(${JSON.stringify(contextPath)}, "utf8"));
const issuePath = "repos/" + repo + "/issues/" + issue.number;
export const localContext = async () => ({
  config, repo, writerId: 101, reviewerId: 102,
  project: { controller: repo, find: () => ({ status: config.statuses.inProgress }) },
  store: { release: async () => {} },
  api: {
    async request(path) {
      if (path === issuePath) return issue;
      throw new Error("Unexpected request " + path);
    },
    async list(path) {
      if (path === issuePath + "/comments") return comments;
      if (path === issuePath + "/dependencies/blocked_by") return [];
      throw new Error("Unexpected list " + path);
    },
  },
});
\`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./lib/local-context.mjs" && context.parentURL.endsWith("/scripts/orchestrator.mjs")) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
    }
    return nextResolve(specifier, context);
  },
});
`,
  );

  async function launch(role) {
    const state = {
      version: 1,
      number: issue.number,
      triagedDigest: acceptanceDigest,
      triage: { ready: true, blockers: [], tdd: { required: true } },
      claim: { issue: issue.number, branch, digest: acceptanceDigest },
      tdd: accepted,
    };
    const ledger = "<!-- workflow-state:v1 -->\n\n```json\n" + JSON.stringify(state) + "\n```\n";
    await writeFile(
      contextPath,
      JSON.stringify({
        config,
        repo,
        issue: acceptedIssue,
        comments: [
          { id: 1, user: { id: 101 }, body: ledger },
          { id: 2, user: { id: 300 }, body: unrelatedComment.repeat(1000) },
        ],
      }),
    );
    await writeFile(capture, "");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        contextHook,
        join(sourceRoot, "scripts/orchestrator.mjs"),
        "worker",
        "--issue",
        String(issue.number),
        "--role",
        role,
      ],
      { cwd: coordinator, env, encoding: "utf8", timeout: 10000 },
    );
    assert.ifError(result.error);
    const calls = (await readFile(capture, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    return { ...result, calls };
  }

  return { launch, worktree, baseline, acceptRed, advance };
}

for (const role of ["test", "implement", "fix"]) {
  test(`fresh ${role} worker receives its accepted issue handoff`, async (t) => {
    const fixture = await workerFixture(t);
    const accepted = role === "test" ? { head: fixture.baseline } : fixture.acceptRed();
    const result = await fixture.launch(role);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.calls.length, 2);
    const [login, worker] = result.calls;
    assert.deepEqual(login.args, ["login", "status"]);
    assert.equal(login.hasExplicitCredentials, false);
    assert.equal(worker.hasExplicitCredentials, false);
    assert.equal(worker.cwd, fixture.worktree);
    assert.ok(worker.args.includes(`fixture-${role}`), "keeps the selected role profile");
    assert.ok(
      worker.args.some(
        (arg) =>
          arg.includes("model_reasoning_effort") &&
          arg.includes({ test: "low", implement: "medium", fix: "high" }[role]),
      ),
    );
    assert.ok(
      !worker.args.some((arg) =>
        ["resume", "--last", "--yolo", "--dangerously-bypass-approvals-and-sandbox"].includes(arg),
      ),
    );
    const prompt = worker.args.find((arg) => arg.includes(issue.title));
    assert.ok(prompt, "includes the issue title");
    for (const required of [
      `#${issue.number}`,
      repo,
      "A retried delivery returns the original acknowledgement.",
      fixture.worktree,
      branch,
      accepted.head,
      acceptanceDigest,
      role === "test" ? testPath : implementationPath,
    ]) {
      assert.ok(prompt.includes(required), `includes ${required}`);
    }
    assert.ok(prompt.length < 8000, "the fresh handoff stays bounded");
    assert.ok(!prompt.includes(unrelatedComment));
    assert.ok(!prompt.includes(unrelatedPath));
    if (role !== "test") {
      assert.ok(prompt.includes(expectedFailures[0]));
      assert.ok(prompt.includes(accepted.evidence.at(-1)), "binds the verified Red evidence");
      assert.ok(!prompt.includes(privateFixturePath), "does not send private test inventory");
    }
  });
}

test("a worker refuses to launch on a branch ahead of the accepted head", async (t) => {
  const fixture = await workerFixture(t);
  fixture.acceptRed();
  fixture.advance();
  const result = await fixture.launch("implement");
  assert.notEqual(result.status, 0, "a clean but stale handoff is rejected");
  assert.match(result.stderr, /head|commit|handoff/i);
  assert.ok(result.calls.every(({ args }) => args.join(" ") === "login status"));
});

test("the implementation prompt identifies the claimed issue", async (t) => {
  const fixture = await workerFixture(t);
  fixture.acceptRed();
  const result = await fixture.launch("implement");
  assert.equal(result.status, 0, result.stderr);
  const prompt = result.calls.at(-1).args.find((arg) => arg.includes(issue.title));
  assert.match(prompt, new RegExp(`claimed issue #${issue.number}\\b`));
});

test("a fresh worker can read the complete accepted snapshot of a long issue", async (t) => {
  const acceptedIssue = {
    ...issue,
    body: [
      "## Diagnostics",
      "Cached delivery trace contains redundant lines.\n".repeat(900),
      "**aCCeptance Criteria**",
      "- A retried delivery returns the original acknowledgement.",
      "## Constraints",
      "- Acknowledgements expire only after the configured retention window.",
    ].join("\n\n"),
  };
  const fixture = await workerFixture(t, acceptedIssue);
  const result = await fixture.launch("test");
  assert.equal(result.status, 0, result.stderr);
  const worker = result.calls.at(-1);
  const prompt = worker.args.find((arg) => arg.includes(acceptedIssue.title));
  assert.ok(
    prompt?.includes(issueDigest(acceptedIssue)),
    "binds the digest of the accepted snapshot",
  );
  assert.ok(Buffer.byteLength(prompt) < 20_000, "a long issue keeps the native handoff compact");
  const { snapshot } = worker;
  assert.ok(snapshot, "advertises a local issue snapshot readable during the native worker launch");
  assert.ok(isAbsolute(snapshot.path));
  assert.ok(
    relative(fixture.worktree, snapshot.path).startsWith("../"),
    "keeps the snapshot outside the assigned worktree",
  );
  assert.equal(
    snapshot.mode & 0o077,
    0,
    "prevents other users from accessing the accepted issue file",
  );
  assert.equal(snapshot.issue.title, acceptedIssue.title);
  assert.equal(snapshot.issue.body, acceptedIssue.body);
  assert.equal(issueDigest(snapshot.issue), issueDigest(acceptedIssue));
});
