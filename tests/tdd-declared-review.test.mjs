import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { outcomeTestSource } from "./helpers/tdd-cli.mjs";
import {
  acceptedName,
  closeDeclaredCycle,
  handBackAfterObservedRed,
  mergeDefaultBranch,
  reachGreen,
  resumeReviewAfterPush,
  secondAcceptedName,
  startCorrectionWithNext,
  startRed,
  succeeds,
  twoOutcomeTestsSource,
} from "./helpers/tdd-iteration.mjs";

test("a declaration that closed a cycle cannot close a later cycle started by next", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterObservedRed(fixture);
  await closeDeclaredCycle(fixture);
  await startCorrectionWithNext(fixture);
  const source = await readFile(join(fixture.cwd, fixture.testFile), "utf8");
  await fixture.commit({ [fixture.testFile]: `${source}// Another layout.\n` }, "refactor again");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /already closed/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("a fresh declaration closes a cycle started by next", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await assert.doesNotReject(() => closeDeclaredCycle(fixture));
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a declared Green after next rejects a Red test that was renamed", async (t) => {
  const fixture = await startRed(t, {
    source: twoOutcomeTestsSource(acceptedName, secondAcceptedName, 2),
  });
  await reachGreen(fixture);
  await startCorrectionWithNext(fixture);
  await fixture.commit(
    { [fixture.testFile]: outcomeTestSource("renamed outcome", 2) },
    "rename the tests",
  );
  fixture.declare("operator", "behavior-preserving: a test refactor");
  await assert.rejects(
    () => fixture.run("verify", "--phase", "green"),
    (error) =>
      error.message.includes(fixture.testId(acceptedName)) &&
      error.message.includes(fixture.testId(secondAcceptedName)),
  );
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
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

test("a declared cycle verifies after merging a default-branch commit that touches package.json", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterObservedRed(fixture);
  await mergeDefaultBranch(fixture, { "package.json": '{"name":"main"}\n' });
  await assert.doesNotReject(() => closeDeclaredCycle(fixture));
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a declared cycle still rejects a direct edit to package.json", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterObservedRed(fixture);
  await fixture.commit({ "package.json": '{"name":"edited"}\n' }, "edit");
  await assert.rejects(() => closeDeclaredCycle(fixture), /cannot change/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("review recovery accepts the ledger of a Green handoff after a push", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const recovery = await resumeReviewAfterPush(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
});

test("review recovery accepts the ledger of a cycle closed by a declaration after a push", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterObservedRed(fixture);
  await closeDeclaredCycle(fixture);
  const recovery = await resumeReviewAfterPush(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
});
