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
const pullNumber = 7;
let checkRunId = 1;
let correctionNumber = 1;

/** Runs the first cycle to an accepted Green that waits for review. */
export async function reachGreen(fixture) {
  await fixture.run("verify", "--phase", "red");
  await fixture.commit(outcomeImplementation, "implement");
  await fixture.run("verify", "--phase", "green");
}

/** Records one completed run of the required check on an exact head. */
function setRequiredCheck(f, head, conclusion) {
  f.checkRuns.set(head, [
    {
      id: checkRunId++,
      name: requiredCheck.name,
      app: { id: requiredCheck.appId },
      head_sha: head,
      status: "completed",
      conclusion,
    },
  ]);
}

/** Records a failed required check on the PR's current local head, with the story in Review. */
export function failRequiredCheckAtHead(fixture) {
  const { f } = fixture;
  const head = fixture.git("rev-parse", "HEAD");
  f.config.ci = { requiredChecks: [requiredCheck] };
  f.item.status = f.config.statuses.review;
  f.pull.head.sha = head;
  setRequiredCheck(f, head, "failure");
  return head;
}

/** Starts a correction cycle with `next` after a failed required check on the Green head. */
export async function startCorrectionWithNext(fixture) {
  failRequiredCheckAtHead(fixture);
  await fixture.run("next", "--pr", String(pullNumber), "--ci");
}

const orchestratorCommandPattern = /grait orchestrator ((?:next)\b[^\n.;`'"]*)/;
const issueOption = "--issue";

/** Extracts the arguments of the `grait orchestrator next` command a refusal suggests, without its issue option. */
export function suggestedNextArgs(refusal) {
  const match = refusal.match(orchestratorCommandPattern);
  assert.ok(match, `The refusal must suggest a grait orchestrator next command: ${refusal}`);
  const args = match[1].trim().split(/\s+/);
  const issueIndex = args.indexOf(issueOption);
  if (issueIndex !== -1) args.splice(issueIndex, 2);
  assert.ok(
    args.every((arg) => !/^<|^N$/.test(arg)),
    `The suggested command must be runnable as given: ${match[0]}`,
  );
  return args;
}

/** Commits a production-only correction that keeps the accepted outcome. */
export function commitProductionCorrection(fixture) {
  return fixture.commit(
    { "outcome.mjs": `export const outcome = 2; // correction ${correctionNumber++}\n` },
    "correct the implementation",
  );
}

/** Commits a refactor of the accepted test file that keeps its tests and their behavior. */
export async function refactorAcceptedTest(fixture, refactor = "// Clearer layout.\n") {
  const source = await readFile(join(fixture.cwd, fixture.testFile), "utf8");
  return fixture.commit({ [fixture.testFile]: source + refactor }, "refactor the test");
}

/** Source of a test the default branch adds that passes before and after the issue's change. */
export function inheritedTestSource(name) {
  return `import { strictEqual } from "node:assert";
import test from "node:test";
import { outcome } from "../outcome.mjs";
test(${JSON.stringify(name)}, () => strictEqual(typeof outcome, "number"));
`;
}

/** Commits the given files on a branch created from the default branch, then returns to the issue branch. */
async function commitOnBranch(fixture, branchName, files, { publish = false } = {}) {
  if (branchName === "main") fixture.git("switch", "--quiet", "main");
  else fixture.git("switch", "--quiet", "-c", branchName, "main");
  await fixture.commit(files, branchName);
  if (publish) fixture.git("push", "--quiet", "origin", branchName);
  fixture.git("switch", "--quiet", "agent/issue-1");
}

/** Merges a default-branch commit that adds the given files into the issue branch. */
export async function mergeDefaultBranch(fixture, files, { resolveWith } = {}) {
  await commitOnBranch(fixture, "main", files, { publish: true });
  if (!resolveWith) return fixture.git("merge", "--quiet", "--no-edit", "main");
  fixture.git("merge", "--quiet", "--no-commit", "--no-ff", "main");
  await fixture.commit(resolveWith, "merge main");
}

/** Merges a default-branch commit that conflicts with the issue branch and commits the resolution. */
export async function mergeDefaultBranchWithConflict(fixture, files, resolution) {
  await commitOnBranch(fixture, "main", files, { publish: true });
  assert.throws(
    () => fixture.git("merge", "--quiet", "--no-edit", "main"),
    "The default-branch merge must conflict",
  );
  return fixture.commit(resolution, "merge main and resolve the conflict");
}

/** Merges a commit from a branch other than the default branch into the issue branch. */
export async function mergeSideBranch(fixture, files) {
  await commitOnBranch(fixture, "side", files);
  return fixture.git("merge", "--quiet", "--no-edit", "side");
}

/** Resumes review for the PR at the current local head, with the required check passing there. */
export function resumeReviewAtHead(fixture) {
  const { f } = fixture;
  const head = fixture.git("rev-parse", "HEAD");
  f.item.status = f.config.statuses.review;
  f.pull.head.sha = head;
  f.pull.base.sha = fixture.git("rev-parse", "main");
  if (f.config.ci) setRequiredCheck(f, head, "success");
  return f.newOrchestrator().resumeReview(pullNumber);
}

/** Pushes a descendant of the Green head and resumes review for the PR at that head. */
export async function resumeReviewAfterPush(fixture) {
  fixture.git("push", "--quiet", "origin", "agent/issue-1");
  await fixture.commit({ "outcome.mjs": "export const outcome = 2; // pushed later\n" }, "push");
  return resumeReviewAtHead(fixture);
}

/**
 * Runs the `grait orchestrator next` command a resume-review refusal suggests, after the required
 * check fails on the refused head, and asserts it starts a tester-owned correction cycle there.
 */
export async function assertSuggestedNextStartsCorrection(fixture, refusal, before) {
  // CI runs the full suite on the refused head, so its required check fails there too.
  const head = failRequiredCheckAtHead(fixture);
  await succeeds(fixture, ...suggestedNextArgs(refusal));
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.owner, "tester");
  assert.equal(tdd.phase, "tests");
  assert.equal(tdd.cycle, before.cycle + 1);
  assert.equal(tdd.head, head, "The cycle starts from the refused head");
  assert.equal(tdd.redHead ?? null, null, "The new cycle has no Red of its own yet");
  assert.notEqual(tdd.phase, "review", "No Green is current on that head");
}

/**
 * Asserts a review reservation is still recorded, then releases it, as the operator does once the
 * harness confirms its reviewer stopped.
 */
export async function releaseReviewAssignment(fixture, assignment) {
  const orchestrator = fixture.f.newOrchestrator();
  const { state } = await orchestrator.ledger.load(pullNumber);
  assert.equal(
    state.reviewAssignment?.id,
    assignment,
    "The reservation stays recorded until it is released explicitly",
  );
  return orchestrator.releaseReview(pullNumber, assignment);
}

/** Source of an extra outcome test appended to an acceptance file that already imports the outcome. */
export function appendedOutcomeTest(name, expectedOutcome) {
  return `test(${JSON.stringify(name)}, () => strictEqual(outcome, ${expectedOutcome}));\n`;
}

/** Resolves with the refusal message of an operation that must be refused. */
export function refusalOf(operation) {
  return operation().then(
    () => assert.fail("The operation must be refused"),
    (error) => error.message,
  );
}

/** Adds the declaration record an earlier GRAIT release wrote to the issue ledger. */
export async function recordLegacyDeclaration(fixture) {
  const ledger = fixture.f.newOrchestrator().ledger;
  const { state } = await ledger.load(1);
  state.tdd.behaviorPreserving = [
    {
      commentId: 900,
      operator: "operator",
      reason: "a test refactor",
      url: "https://github.com/example/repo/issues/1#issuecomment-900",
      cycle: 2,
      head: state.tdd.head,
    },
  ];
  await ledger.save(1);
}

const helperFixtureFile = "tests/helpers/outcome-fixture.mjs";

/** Treats helper modules as test fixtures while the runner keeps selecting only test files. */
export function configureHelperFixtures(fixture) {
  const { tdd } = fixture.f.config;
  tdd.testPatterns = [...tdd.testPatterns, "tests/helpers/*.mjs"];
  tdd.runner = { ...tdd.runner, filePatterns: ["tests/*.test.mjs"] };
  return helperFixtureFile;
}

/** Source of a test helper fixture that exports the accepted outcome. */
export function helperFixtureSource(expectedOutcome, note = "") {
  return `export const expectedOutcome = ${expectedOutcome};\n${note}`;
}

/** Source of an acceptance test that reads its expected outcome from the helper fixture. */
export function helperBackedTestSource(name) {
  return `import { strictEqual } from "node:assert";
import test from "node:test";
import { outcome } from "../outcome.mjs";
import { expectedOutcome } from "./helpers/outcome-fixture.mjs";
test(${JSON.stringify(name)}, () => strictEqual(outcome, expectedOutcome));
`;
}
