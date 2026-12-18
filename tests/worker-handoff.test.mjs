import assert from "node:assert/strict";
import { isAbsolute, relative } from "node:path";
import test from "node:test";
import { issueDigest } from "../scripts/lib/policy.mjs";
import {
  issue,
  repo,
  acceptanceDigest,
  branch,
  testPath,
  implementationPath,
  unrelatedPath,
  expectedFailures,
  privateFixturePath,
  unrelatedComment,
  createWorkerFixture,
} from "./helpers/worker-handoff.mjs";

for (const role of ["test", "implement", "fix"]) {
  test(`fresh ${role} worker receives its accepted issue handoff`, async (t) => {
    const fixture = await createWorkerFixture(t);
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
  const fixture = await createWorkerFixture(t);
  fixture.acceptRed();
  fixture.advance();
  const result = await fixture.launch("implement");
  assert.notEqual(result.status, 0, "a clean but stale handoff is rejected");
  assert.match(result.stderr, /head|commit|handoff/i);
  assert.ok(result.calls.every(({ args }) => args.join(" ") === "login status"));
});

test("the implementation prompt identifies the claimed issue", async (t) => {
  const fixture = await createWorkerFixture(t);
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
  const fixture = await createWorkerFixture(t, acceptedIssue);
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
