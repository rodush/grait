import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createTddCliFixture, outcomeTestSource } from "./tdd-cli.mjs";

export const acceptedName = "accepted outcome";

export const succeeds = (fixture, ...args) => assert.doesNotReject(() => fixture.run(...args));

export async function startRed(t, { expectedOutcome = 2, source } = {}) {
  const fixture = await createTddCliFixture(t);
  if (source) await fixture.commit({ [fixture.testFile]: source }, "tests");
  else await fixture.commitTest(acceptedName, expectedOutcome);
  return fixture;
}

/** Leaves the cycle tester-owned after an implementer hands back a contract-based test concern. */
export async function handBackAfterImplementation(fixture) {
  await fixture.redWithExpected();
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await fixture.run("handoff", "--reason", "The accepted fixture needs a correction");
}

export const secondAcceptedName = "second accepted outcome";

/** Source of one acceptance file holding two outcome tests that share a single import. */
export function twoOutcomeTestsSource(firstName, secondName, expectedOutcome) {
  return `import { strictEqual } from "node:assert";
import test from "node:test";
import { outcome } from "../outcome.mjs";
test(${JSON.stringify(firstName)}, () => strictEqual(outcome, ${expectedOutcome}));
test(${JSON.stringify(secondName)}, () => strictEqual(outcome, ${expectedOutcome}));
`;
}

/** Hands a tester-owned cycle back after an implementation whose Red was observed, not declared. */
export async function handBackAfterObservedRed(fixture) {
  await fixture.run("verify", "--phase", "red");
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await fixture.run("handoff", "--reason", "The accepted fixture needs a correction");
}

export const rescopedName = "rescoped outcome";

/** Rewrites the issue branch from the default branch with a rescoped acceptance test. */
export async function rescopeBranch(fixture) {
  fixture.git("reset", "--quiet", "--hard", "main");
  await fixture.commit(
    { [fixture.testFile]: outcomeTestSource(rescopedName, 2) },
    "rescoped acceptance test",
  );
}

const outcomeImplementation = { "outcome.mjs": "export const outcome = 2;\n" };

/** Rewrites the issue branch from the default branch as one commit holding the accepted test and implementation. */
export async function squashBranchFromDefault(fixture) {
  fixture.git("reset", "--quiet", "--hard", "main");
  await fixture.commit(
    { [fixture.testFile]: outcomeTestSource(acceptedName, 2), ...outcomeImplementation },
    "squashed acceptance test and implementation",
  );
}
const requiredCheck = { name: "Delivery validation", appId: 7 };
const declarationText = "behavior-preserving: a test refactor";
const pullNumber = 7;
let checkRunId = 1;

/** Runs the first cycle to an accepted Green that waits for review. */
export async function reachGreen(fixture) {
  await fixture.run("verify", "--phase", "red");
  await fixture.commit(outcomeImplementation, "implement");
  await fixture.run("verify", "--phase", "green");
}

/** Starts a correction cycle with `next` after a failed required check on the Green head. */
export async function startCorrectionWithNext(fixture) {
  const { f } = fixture;
  const head = fixture.git("rev-parse", "HEAD");
  f.config.ci = { requiredChecks: [requiredCheck] };
  f.item.status = f.config.statuses.review;
  f.pull.head.sha = head;
  f.checkRuns.set(head, [
    {
      id: checkRunId++,
      name: requiredCheck.name,
      app: { id: requiredCheck.appId },
      head_sha: head,
      status: "completed",
      conclusion: "failure",
    },
  ]);
  await fixture.run("next", "--pr", String(pullNumber), "--ci");
}

/** Commits a test refactor with a fresh comment and closes the tester-owned cycle with it. */
export async function closeDeclaredCycle(fixture, refactor = "// Clearer layout.\n") {
  const source = await readFile(join(fixture.cwd, fixture.testFile), "utf8");
  await fixture.commit({ [fixture.testFile]: source + refactor }, "refactor the test");
  fixture.declare("operator", declarationText);
  await fixture.run("verify", "--phase", "green");
}

/** Merges a default-branch commit that adds the given files into the issue branch. */
export async function mergeDefaultBranch(fixture, files, { resolveWith } = {}) {
  fixture.git("switch", "--quiet", "main");
  await fixture.commit(files, "main");
  fixture.git("push", "--quiet", "origin", "main");
  fixture.git("switch", "--quiet", "agent/issue-1");
  if (!resolveWith) return fixture.git("merge", "--quiet", "--no-edit", "main");
  fixture.git("merge", "--quiet", "--no-commit", "--no-ff", "main");
  await fixture.commit(resolveWith, "merge main");
}

/** Pushes a descendant of the Green head and resumes review for the PR at that head. */
export async function resumeReviewAfterPush(fixture) {
  const { f } = fixture;
  fixture.git("push", "--quiet", "origin", "agent/issue-1");
  await fixture.commit({ "outcome.mjs": "export const outcome = 2; // pushed later\n" }, "push");
  const base = fixture.git("rev-parse", "main");
  f.item.status = f.config.statuses.review;
  f.pull.head.sha = fixture.git("rev-parse", "HEAD");
  f.pull.base.sha = base;
  return f.newOrchestrator().resumeReview(pullNumber);
}
