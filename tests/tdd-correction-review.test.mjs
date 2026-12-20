import test from "node:test";
import assert from "node:assert/strict";
import { outcomeTestSource } from "./helpers/tdd-cli.mjs";
import {
  acceptedName,
  commitProductionCorrection,
  inheritedTestSource,
  mergeDefaultBranch,
  reachGreen,
  recordLegacyDeclaration,
  refactorAcceptedTest,
  refusalOf,
  resumeReviewAfterPush,
  secondAcceptedName,
  startCorrectionWithNext,
  startRed,
  succeeds,
  twoOutcomeTestsSource,
} from "./helpers/tdd-iteration.mjs";

test("a correction cycle started by next that changes no tests closes with Green alone", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  const head = await commitProductionCorrection(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.equal(tdd.owner, null);
  assert.equal(tdd.head, head);
  assert.equal(tdd.cycle, 2);
  assert.ok(
    !(fixture.f.comments.get(1) || []).some(({ body }) => /behavior-preserving/i.test(body)),
    "No operator comment takes part in the cycle",
  );
});

test("each later test-free correction cycle also closes with Green alone", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await commitProductionCorrection(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  await startCorrectionWithNext(fixture);
  await commitProductionCorrection(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.equal(tdd.cycle, 3);
});

test("a test-free correction whose change fails a Red test is rejected and names its ID", async (t) => {
  const fixture = await startRed(t, {
    source: twoOutcomeTestsSource(acceptedName, secondAcceptedName, 2),
  });
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit({ "outcome.mjs": "export const outcome = 3;\n" }, "break the outcome");
  const refusal = await refusalOf(() => fixture.run("verify", "--phase", "green"));
  assert.ok(refusal.includes(fixture.testId(acceptedName)), refusal);
  assert.ok(refusal.includes(fixture.testId(secondAcceptedName)), refusal);
  assert.equal((await fixture.ledger()).tdd.phase, "tests");
});

test("a correction cycle started by next that edits an existing test closes with Green alone", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  const head = await refactorAcceptedTest(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.equal(tdd.head, head);
  assert.equal(tdd.cycle, 2);
});

test("a correction cycle started by next that edits a test and restores it closes with Green alone", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit(
    { [fixture.testFile]: twoOutcomeTestsSource(acceptedName, "added outcome", 2) },
    "add a test",
  );
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 2) }, "restore");
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a correction cycle started by next that adds a new test ID needs a Red", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit(
    { [fixture.testFile]: twoOutcomeTestsSource(acceptedName, "added outcome", 2) },
    "add a test",
  );
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /\bRed\b/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("a correction cycle started by next that edits tests closes Green only when every Red ID passes", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 3) }, "change test");
  const refusal = await refusalOf(() => fixture.run("verify", "--phase", "green"));
  assert.ok(refusal.includes(fixture.testId(acceptedName)), refusal);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("an operator behavior-preserving comment is not consulted or recorded by a test-free correction", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await commitProductionCorrection(fixture);
  fixture.declare("operator", "behavior-preserving: a production correction");
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.doesNotMatch(JSON.stringify(tdd), /a production correction/);
});

test("an edit to a path main also changed, made inside the merge commit, blocks Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.run("verify", "--phase", "red");
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await mergeDefaultBranch(
    fixture,
    { "package.json": '{"name":"main"}\n' },
    { resolveWith: { "package.json": '{"name":"evil"}\n' } },
  );
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /cannot change/);
  assert.equal((await fixture.ledger()).tdd.owner, "implementer");
});

test("a clean merge of a protected path from the default branch does not block Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await mergeDefaultBranch(fixture, { "package.json": '{"name":"main"}\n' });
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a test-free correction cycle closes with Green after merging a default-branch commit that touches package.json", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await mergeDefaultBranch(fixture, { "package.json": '{"name":"main"}\n' });
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("tests a default-branch merge brings into a correction cycle do not require a Red", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await mergeDefaultBranch(fixture, {
    "tests/inherited.test.mjs": inheritedTestSource("inherited outcome"),
  });
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a correction cycle still rejects a direct edit to package.json", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit({ "package.json": '{"name":"edited"}\n' }, "edit");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /cannot change/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("review recovery accepts the ledger of a Green handoff after a push", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const recovery = await resumeReviewAfterPush(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
});

test("review recovery accepts the ledger of a test-free correction cycle after a push", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await commitProductionCorrection(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  const recovery = await resumeReviewAfterPush(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
});

test("a ledger holding a declaration recorded by an earlier release still loads and recovers review", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await recordLegacyDeclaration(fixture);
  assert.equal((await fixture.ledger()).tdd.phase, "review");
  await startCorrectionWithNext(fixture);
  await commitProductionCorrection(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  const recovery = await resumeReviewAfterPush(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
});

const testerHandoffsWithoutNewIds = [
  ["changes no tests", async () => {}],
  ["only refactors an accepted test", refactorAcceptedTest],
];

for (const [change, editTests] of testerHandoffsWithoutNewIds)
  test(`a tester in a correction cycle that ${change} hands the fix to the implementer without a Red`, async (t) => {
    const fixture = await startRed(t);
    await reachGreen(fixture);
    await startCorrectionWithNext(fixture);
    const { expectedFailures } = (await fixture.ledger()).tdd;
    await editTests(fixture);
    await succeeds(fixture, "handoff", "--reason", "The production code needs the correction");
    const handedOff = (await fixture.ledger()).tdd;
    assert.equal(handedOff.owner, "implementer");
    assert.equal(handedOff.cycle, 2);
    assert.deepEqual(
      handedOff.expectedFailures,
      expectedFailures,
      "The accepted Red IDs carry over",
    );
    const head = await commitProductionCorrection(fixture);
    await succeeds(fixture, "verify", "--phase", "green");
    const { tdd } = await fixture.ledger();
    assert.equal(tdd.phase, "review");
    assert.equal(tdd.owner, null);
    assert.equal(tdd.head, head);
  });

test("a tester handoff in a correction cycle that adds a new test ID is refused and names Red", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit(
    { [fixture.testFile]: twoOutcomeTestsSource(acceptedName, "added outcome", 2) },
    "add a test",
  );
  const refusal = await refusalOf(() =>
    fixture.run("handoff", "--reason", "The production code needs the correction"),
  );
  assert.match(refusal, /\bRed\b/);
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.owner, "tester");
  assert.equal(tdd.phase, "tests");
});
