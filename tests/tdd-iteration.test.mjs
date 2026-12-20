import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTddCliFixture, outcomeTestSource } from "./helpers/tdd-cli.mjs";
import {
  acceptedName,
  configureHelperFixtures,
  handBackAfterImplementation,
  helperBackedTestSource,
  helperFixtureSource,
  handBackAfterObservedRed,
  inheritedTestSource,
  refusalOf,
  secondAcceptedName,
  twoOutcomeTestsSource,
  startRed,
  succeeds,
} from "./helpers/tdd-iteration.mjs";

test("Red without --expected records the observed assertion failures and hands off", async (t) => {
  const fixture = await startRed(t);
  await succeeds(fixture, "verify", "--phase", "red");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.owner, "implementer");
  assert.equal(tdd.phase, "implementation");
  assert.deepEqual(tdd.expectedFailures, [fixture.testId(acceptedName)]);
});

const infrastructureSources = [
  [
    "an import error",
    `import test from "node:test";\nimport "../missing-module.mjs";\ntest("x", () => {});\n`,
    /import|infrastructure/i,
  ],
  ["a syntax error", `test("x", () => {\n`, /syntax|infrastructure/i],
];

for (const [kind, source, cause] of infrastructureSources)
  test(`Red without --expected rejects ${kind} and names the cause`, async (t) => {
    const fixture = await startRed(t, { source });
    await assert.rejects(() => fixture.run("verify", "--phase", "red"), cause);
    assert.equal((await fixture.ledger()).tdd.owner, "tester");
  });

test("Red without --expected rejects tests that do not fail and names the cause", async (t) => {
  const fixture = await startRed(t, { expectedOutcome: 1 });
  await assert.rejects(() => fixture.run("verify", "--phase", "red"), /no (failing|failures)/i);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("Red with --expected still fails when the observed failures differ", async (t) => {
  const fixture = await startRed(t);
  await writeFile(fixture.expectedPath, JSON.stringify([fixture.testId("another outcome")]));
  await assert.rejects(() =>
    fixture.run("verify", "--phase", "red", "--expected", fixture.expectedPath),
  );
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("an implementer iterates from an observed Red to Green without an expected list", async (t) => {
  const fixture = await startRed(t);
  await succeeds(fixture, "verify", "--phase", "red");
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.equal(tdd.owner, null);
});

test("Green with a recorded expected list passes only when every accepted test passes", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  assert.deepEqual((await fixture.ledger()).tdd.expectedFailures, [fixture.testId(acceptedName)]);
  await fixture.commit({ "outcome.mjs": "export const outcome = 3;\n" }, "incomplete");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"));
  assert.equal((await fixture.ledger()).tdd.phase, "implementation");
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("Green rejects an implementer edit to an accepted test that leaves it failing", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit(
    {
      "outcome.mjs": "export const outcome = 2;\n",
      [fixture.testFile]: outcomeTestSource(acceptedName, 1),
    },
    "change the test",
  );
  const refusal = await refusalOf(() => fixture.run("verify", "--phase", "green"));
  assert.ok(refusal.includes(fixture.testId(acceptedName)), refusal);
  assert.equal((await fixture.ledger()).tdd.phase, "implementation");
});

test("an implementer edit to an existing accepted test does not block Green when every accepted test passes", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit(
    {
      "outcome.mjs": "export const outcome = 2;\n",
      [fixture.testFile]: outcomeTestSource(acceptedName, 2) + "// Inlined literal.\n",
    },
    "implement and tidy the test",
  );
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.equal(tdd.owner, null);
});

test("an implementer edit to an existing test helper fixture does not block Green", async (t) => {
  const fixture = await createTddCliFixture(t);
  const helperFile = configureHelperFixtures(fixture);
  await fixture.commit(
    {
      [helperFile]: helperFixtureSource(2),
      [fixture.testFile]: helperBackedTestSource(acceptedName),
    },
    "tests",
  );
  await succeeds(fixture, "verify", "--phase", "red");
  await fixture.commit(
    {
      "outcome.mjs": "export const outcome = 2;\n",
      [helperFile]: helperFixtureSource(2, "// Moved helper.\n"),
    },
    "implement and move the helper",
  );
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("an implementer edit to an existing accepted test does not block a handoff", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit(
    {
      "outcome.mjs": "export const outcome = 2;\n",
      [fixture.testFile]: outcomeTestSource(acceptedName, 2) + "// Inlined literal.\n",
    },
    "implement and tidy the test",
  );
  await succeeds(fixture, "handoff", "--reason", "The accepted fixture needs a correction");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.owner, "tester");
  assert.equal(tdd.cycle, 2);
});

test("Green decides on the net change: an implementer test edit restored by a later commit does not block it", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit(
    {
      "outcome.mjs": "export const outcome = 2;\n",
      [fixture.testFile]: twoOutcomeTestsSource(acceptedName, "temporary outcome", 2),
    },
    "implement and add a temporary test",
  );
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 2) }, "restore");
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a merge from the default branch that adds a test does not block Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  fixture.git("switch", "--quiet", "main");
  await fixture.commit({ "tests/inherited.test.mjs": inheritedTestSource("inherited") }, "main");
  fixture.git("push", "--quiet", "origin", "main");
  fixture.git("switch", "--quiet", "agent/issue-1");
  fixture.git("merge", "--quiet", "--no-edit", "main");
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a direct edit after a default-branch merge that leaves an accepted test failing blocks Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  fixture.git("switch", "--quiet", "main");
  await fixture.commit({ "tests/inherited.test.mjs": outcomeTestSource("inherited", 1) }, "main");
  fixture.git("push", "--quiet", "origin", "main");
  fixture.git("switch", "--quiet", "agent/issue-1");
  fixture.git("merge", "--quiet", "--no-edit", "main");
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 1) }, "weaken");
  const refusal = await refusalOf(() => fixture.run("verify", "--phase", "green"));
  assert.ok(refusal.includes(fixture.testId(acceptedName)), refusal);
  assert.equal((await fixture.ledger()).tdd.phase, "implementation");
});

const testCorrectionCycles = [
  [
    "a test refactor",
    2,
    outcomeTestSource(acceptedName, 2) + "// Same behavior, clearer layout.\n",
  ],
  ["a fixture correction", 3, outcomeTestSource(acceptedName, 2)],
];

for (const [reason, originalOutcome, corrected] of testCorrectionCycles)
  test(`a correction cycle that edits an existing test without adding a test ID closes with Green alone: ${reason}`, async (t) => {
    const fixture = await startRed(t, { expectedOutcome: originalOutcome });
    await handBackAfterImplementation(fixture);
    const head = await fixture.commit({ [fixture.testFile]: corrected }, "correct the test");
    fixture.declare("operator", `behavior-preserving: ${reason}`);
    await succeeds(fixture, "verify", "--phase", "green");
    const { tdd } = await fixture.ledger();
    assert.equal(tdd.phase, "review");
    assert.equal(tdd.owner, null);
    assert.equal(tdd.head, head);
    assert.doesNotMatch(JSON.stringify(tdd), new RegExp(reason));
  });

test("a correction cycle that adds a new test ID without a Red is rejected", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await fixture.commit(
    { [fixture.testFile]: twoOutcomeTestsSource(acceptedName, "added outcome", 2) },
    "add a test",
  );
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /\bRed\b/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("a correction cycle decides on the net change: a test added and then removed closes with Green alone", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await fixture.commit(
    { [fixture.testFile]: twoOutcomeTestsSource(acceptedName, "added outcome", 2) },
    "add a test",
  );
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 2) }, "remove it");
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a behavior-preserving comment from a non-operator is not consulted", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await fixture.commit(
    { [fixture.testFile]: outcomeTestSource(acceptedName, 2) + "// Clearer layout.\n" },
    "refactor",
  );
  fixture.declare("outsider", "behavior-preserving: trust me");
  await succeeds(fixture, "verify", "--phase", "green");
  const { tdd } = await fixture.ledger();
  assert.equal(tdd.phase, "review");
  assert.doesNotMatch(JSON.stringify(tdd), /trust me/);
});

test("a correction cycle in which a Red test was renamed needs a Red for the new test ID", async (t) => {
  const fixture = await startRed(t, {
    source: twoOutcomeTestsSource(acceptedName, secondAcceptedName, 2),
  });
  await handBackAfterObservedRed(fixture);
  await fixture.commit({ [fixture.testFile]: outcomeTestSource("renamed outcome", 2) }, "rename");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /\bRed\b/);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("a correction cycle that drops a Red test fails Green on the missing test ID", async (t) => {
  const fixture = await startRed(t, {
    source: twoOutcomeTestsSource(acceptedName, secondAcceptedName, 2),
  });
  await handBackAfterObservedRed(fixture);
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 2) }, "drop a test");
  const refusal = await refusalOf(() => fixture.run("verify", "--phase", "green"));
  assert.ok(refusal.includes(fixture.testId(secondAcceptedName)), refusal);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});
