import test from "node:test";
import assert from "node:assert/strict";
import {
  closeDeclaredCycle,
  handBackAfterImplementation,
  handBackAfterObservedRed,
  rescopeBranch,
  rescopedName,
  squashBranchFromDefault,
  startRed,
  succeeds,
} from "./helpers/tdd-iteration.mjs";

const issueBranch = "agent/issue-1";

test("a rewrite of an unpublished branch is accepted at Red without editing the ledger", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await rescopeBranch(fixture);
  await succeeds(fixture, "verify", "--phase", "red");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.owner, "implementer");
  assert.equal(tdd.head, fixture.git("rev-parse", "HEAD"));
  assert.deepEqual(tdd.expectedFailures, [fixture.testId(rescopedName)]);
});

test("the ledger records no published state after an accepted rewrite", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await rescopeBranch(fixture);
  await succeeds(fixture, "verify", "--phase", "red");
  assert.doesNotMatch(JSON.stringify(await fixture.ledger()), /publish/i);
});

test("a rewrite is rejected when the central repository has the branch with the old head", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  fixture.git("push", "--quiet", "origin", issueBranch);
  const before = await fixture.ledger();
  await rescopeBranch(fixture);
  await assert.rejects(
    () => fixture.run("verify", "--phase", "red"),
    (error) => /published/i.test(error.message) && error.message.includes(issueBranch),
  );
  assert.deepEqual((await fixture.ledger()).tdd, before.tdd);
});

test("a branch deleted from the central repository counts as unpublished again", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  fixture.git("push", "--quiet", "origin", issueBranch);
  fixture.git("push", "--quiet", "origin", "--delete", issueBranch);
  await rescopeBranch(fixture);
  await succeeds(fixture, "verify", "--phase", "red");
  assert.equal((await fixture.ledger()).tdd.owner, "implementer");
});

test("a central branch with the same name blocks the rewrite even without the old head", async (t) => {
  const fixture = await startRed(t);
  fixture.git("push", "--quiet", "origin", issueBranch);
  await handBackAfterImplementation(fixture);
  const before = await fixture.ledger();
  await rescopeBranch(fixture);
  await assert.rejects(
    () => fixture.run("verify", "--phase", "red"),
    (error) => /published/i.test(error.message) && error.message.includes(issueBranch),
  );
  assert.deepEqual((await fixture.ledger()).tdd, before.tdd);
});

test("a declaration cannot close a cycle after a rewrite dropped the accepted Red", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterObservedRed(fixture);
  await squashBranchFromDefault(fixture);
  await assert.rejects(() => closeDeclaredCycle(fixture), /accepted Red record/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("Red evidence bound to a dropped head does not carry over to Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.run("verify", "--phase", "red");
  await rescopeBranch(fixture);
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"));
  assert.equal((await fixture.ledger()).tdd.phase, "implementation");
});
