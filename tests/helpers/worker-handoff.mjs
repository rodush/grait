import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { issueDigest } from "../../scripts/lib/policy.mjs";
import { createHandoff, handoffToImplementer } from "../../scripts/lib/tdd.mjs";

const sourceRoot = fileURLToPath(new URL("../..", import.meta.url));

const baseConfig = JSON.parse(await readFile(join(sourceRoot, "workflow.config.json"), "utf8"));

export const issue = {
  number: 42,
  title: "Preserve delivery acknowledgements",
  body: "## Acceptance criteria\n\n- A retried delivery returns the original acknowledgement.",
  state: "open",
  user: { login: "operator" },
  labels: [],
};

export const repo = "acme/service";

export const acceptanceDigest = issueDigest(issue);

export const branch = `agent/issue-${issue.number}`;

export const testPath = "acceptance/**";

export const implementationPath = "delivery/**";

export const unrelatedPath = "examples/**";

export const expectedFailures = ["acceptance/delivery.test.mjs::retries preserve acknowledgements"];

export const privateFixturePath = "acceptance/private-fixture.test.mjs";

export const unrelatedComment = "Unrelated issue conversation from another worker";

export async function createWorkerFixture(t, acceptedIssue = issue) {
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
