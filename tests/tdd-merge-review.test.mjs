import test from "node:test";
import assert from "node:assert/strict";
import { outcomeTestSource } from "./helpers/tdd-cli.mjs";
import {
  acceptedName,
  commitProductionCorrection,
  failRequiredCheckAtHead,
  inheritedTestSource,
  mergeDefaultBranch,
  mergeDefaultBranchWithConflict,
  mergeSideBranch,
  reachGreen,
  refusalOf,
  resumeReviewAfterPush,
  resumeReviewAtHead,
  startCorrectionWithNext,
  startRed,
  succeeds,
  suggestedNextArgs,
  twoOutcomeTestsSource,
} from "./helpers/tdd-iteration.mjs";

const inheritedFile = "tests/inherited.test.mjs";
const mainCheckName = "main outcome check";

test("resume-review after a clean merge from the default branch runs Green and assigns a re-review without a Red", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const before = (await fixture.ledger()).tdd;
  await mergeDefaultBranch(fixture, {
    [inheritedFile]: inheritedTestSource("inherited outcome"),
    "docs/main.md": "Main moved on.\n",
  });
  const merged = fixture.git("rev-parse", "HEAD");
  const recovery = await resumeReviewAtHead(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
  assert.equal(recovery.head, merged);
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.head, merged);
  assert.equal(tdd.phase, "review");
  assert.equal(tdd.owner, null);
  assert.equal(tdd.cycle, before.cycle, "No tester-first cycle starts");
  assert.equal(tdd.evidence.length, before.evidence.length + 1, "One fresh Green is recorded");
});

test("resume-review accepts a merge whose test-path conflict resolution keeps the PR's tests and main's", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await mergeDefaultBranchWithConflict(
    fixture,
    { [fixture.testFile]: inheritedTestSource(mainCheckName) },
    { [fixture.testFile]: twoOutcomeTestsSource(acceptedName, mainCheckName, 2) },
  );
  const merged = fixture.git("rev-parse", "HEAD");
  const recovery = await resumeReviewAtHead(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
  assert.equal(recovery.head, merged);
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.head, merged);
  assert.equal(tdd.cycle, 1);
});

test("a test brought in by the merge that fails refuses resume-review with the correction path", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const before = (await fixture.ledger()).tdd;
  // Main's test holds on main and fails once the PR's implementation is merged with it.
  await mergeDefaultBranch(fixture, { [inheritedFile]: outcomeTestSource("inherited outcome", 1) });
  const refusal = await refusalOf(() => resumeReviewAtHead(fixture));
  assert.ok(refusal.includes(`${inheritedFile}::inherited outcome`), refusal);
  assert.match(refusal, /grait orchestrator next\b/);
  assert.deepEqual((await fixture.ledger()).tdd, before, "No Green is recorded for the merge");
});

test("the correction path a failing merged-in test suggests starts a correction cycle on the merged head", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const before = (await fixture.ledger()).tdd;
  await mergeDefaultBranch(fixture, { [inheritedFile]: outcomeTestSource("inherited outcome", 1) });
  const refusal = await refusalOf(() => resumeReviewAtHead(fixture));
  // CI runs the full suite on the merged head, so its required check fails there too.
  const merged = failRequiredCheckAtHead(fixture);
  const suggested = suggestedNextArgs(refusal);
  await succeeds(fixture, ...suggested);
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.owner, "tester");
  assert.equal(tdd.phase, "tests");
  assert.equal(tdd.cycle, before.cycle + 1);
  assert.equal(tdd.head, merged, "The cycle starts from the merged head");
  assert.equal(tdd.evidence.length, before.evidence.length, "No Green is recorded on the merge");
});

test("a production-only correction after a failed check on the merged head closes with Green and re-review", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await mergeDefaultBranch(fixture, { [inheritedFile]: inheritedTestSource("inherited outcome") });
  const recovered = await resumeReviewAtHead(fixture).catch((error) => ({ error }));
  assert.equal(recovered.action, "review", recovered.error?.message);
  await startCorrectionWithNext(fixture);
  await commitProductionCorrection(fixture);
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
  const recovery = await resumeReviewAfterPush(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
});

test("a conflict resolution that adds a new PR-specific test path still needs a tester Red", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const before = (await fixture.ledger()).tdd;
  await mergeDefaultBranchWithConflict(
    fixture,
    { [fixture.testFile]: inheritedTestSource(mainCheckName) },
    {
      [fixture.testFile]: twoOutcomeTestsSource(acceptedName, mainCheckName, 2),
      "tests/extra.test.mjs": inheritedTestSource("extra outcome"),
    },
  );
  await assert.rejects(() => resumeReviewAtHead(fixture), /tester|\bRed\b/);
  assert.deepEqual((await fixture.ledger()).tdd, before);
});

test("a direct test commit after the merge still needs a tester Red", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const before = (await fixture.ledger()).tdd;
  await mergeDefaultBranch(fixture, { "docs/main.md": "Main moved on.\n" });
  await fixture.commit(
    { [fixture.testFile]: `${outcomeTestSource(acceptedName, 2)}// Edited after the merge.\n` },
    "edit the test",
  );
  await assert.rejects(() => resumeReviewAtHead(fixture), /tester|\bRed\b/);
  assert.deepEqual((await fixture.ledger()).tdd, before);
});

test("a merge from a branch other than the default branch keeps requiring a tester handoff", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  const before = (await fixture.ledger()).tdd;
  await mergeSideBranch(fixture, { "tests/side.test.mjs": inheritedTestSource("side outcome") });
  await assert.rejects(
    () => resumeReviewAtHead(fixture),
    /outside trusted default-branch ancestry/,
  );
  assert.deepEqual((await fixture.ledger()).tdd, before);
});

test("an operator behavior-preserving comment changes nothing when resuming review after a merge", async (t) => {
  const fixture = await startRed(t);
  await reachGreen(fixture);
  await mergeDefaultBranch(fixture, { "docs/main.md": "Main moved on.\n" });
  fixture.declare("operator", "behavior-preserving: merged main");
  const recovery = await resumeReviewAtHead(fixture).catch((error) => ({ error }));
  assert.equal(recovery.action, "review", recovery.error?.message);
  assert.doesNotMatch(JSON.stringify((await fixture.ledger()).tdd), /merged main/);
});
