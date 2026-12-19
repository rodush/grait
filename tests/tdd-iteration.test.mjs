import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { outcomeTestSource } from "./helpers/tdd-cli.mjs";
import {
  acceptedName,
  handBackAfterImplementation,
  handBackAfterObservedRed,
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

test("Green rejects an implementer edit to an accepted test", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit(
    {
      "outcome.mjs": "export const outcome = 2;\n",
      [fixture.testFile]: outcomeTestSource(acceptedName, 1),
    },
    "weaken the test",
  );
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /cannot change/);
  assert.equal((await fixture.ledger()).tdd.phase, "implementation");
});

test("a merge from the default branch that adds a test does not block Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  fixture.git("switch", "--quiet", "main");
  await fixture.commit({ "tests/inherited.test.mjs": outcomeTestSource("inherited", 1) }, "main");
  fixture.git("push", "--quiet", "origin", "main");
  fixture.git("switch", "--quiet", "agent/issue-1");
  fixture.git("merge", "--quiet", "--no-edit", "main");
  await succeeds(fixture, "verify", "--phase", "green");
  assert.equal((await fixture.ledger()).tdd.phase, "review");
});

test("a direct edit to an accepted test after a default-branch merge still blocks Green", async (t) => {
  const fixture = await startRed(t);
  await fixture.redWithExpected();
  await fixture.commit({ "outcome.mjs": "export const outcome = 2;\n" }, "implement");
  fixture.git("switch", "--quiet", "main");
  await fixture.commit({ "tests/inherited.test.mjs": outcomeTestSource("inherited", 1) }, "main");
  fixture.git("push", "--quiet", "origin", "main");
  fixture.git("switch", "--quiet", "agent/issue-1");
  fixture.git("merge", "--quiet", "--no-edit", "main");
  await fixture.commit({ [fixture.testFile]: outcomeTestSource(acceptedName, 1) }, "weaken");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /cannot change/);
});

const behaviorPreservingCycles = [
  [
    "a test refactor",
    2,
    outcomeTestSource(acceptedName, 2) + "// Same behavior, clearer layout.\n",
  ],
  ["a fixture correction", 3, outcomeTestSource(acceptedName, 2)],
];

for (const [reason, originalOutcome, corrected] of behaviorPreservingCycles)
  test(`a cycle declared behavior-preserving by an operator closes with Green only: ${reason}`, async (t) => {
    const fixture = await startRed(t, { expectedOutcome: originalOutcome });
    await handBackAfterImplementation(fixture);
    await fixture.commit({ [fixture.testFile]: corrected }, "correct the test");
    fixture.declare("operator", `behavior-preserving: ${reason}`);
    await succeeds(fixture, "verify", "--phase", "green");
    const { tdd } = await fixture.ledger();
    assert.equal(tdd.phase, "review");
    assert.equal(tdd.owner, null);
    assert.match(JSON.stringify(tdd), new RegExp(`operator.*${reason}|${reason}.*operator`));
  });

test("an undeclared cycle without a Red is rejected", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await fixture.commit(
    { [fixture.testFile]: outcomeTestSource(acceptedName, 2) + "// Clearer layout.\n" },
    "refactor",
  );
  await assert.rejects(() => fixture.run("verify", "--phase", "green"));
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

test("a behavior-preserving declaration from a non-operator is rejected", async (t) => {
  const fixture = await startRed(t);
  await handBackAfterImplementation(fixture);
  await fixture.commit(
    { [fixture.testFile]: outcomeTestSource(acceptedName, 2) + "// Clearer layout.\n" },
    "refactor",
  );
  fixture.declare("outsider", "behavior-preserving: trust me");
  await assert.rejects(() => fixture.run("verify", "--phase", "green"), /operator|declar/i);
  assert.equal((await fixture.ledger()).tdd.owner, "tester");
});

const renamedOrDroppedTests = [
  ["renamed", acceptedName, outcomeTestSource("renamed outcome", 2)],
  ["dropped", secondAcceptedName, outcomeTestSource(acceptedName, 2)],
];

for (const [change, missingName, corrected] of renamedOrDroppedTests)
  test(`Green on a declared cycle rejects a Red test that was ${change} and names its ID`, async (t) => {
    const fixture = await startRed(t, {
      source: twoOutcomeTestsSource(acceptedName, secondAcceptedName, 2),
    });
    await handBackAfterObservedRed(fixture);
    const corrections = { [fixture.testFile]: corrected };
    await fixture.commit(corrections, "correct the test");
    fixture.declare("operator", "behavior-preserving: a test refactor");
    await assert.rejects(
      () => fixture.run("verify", "--phase", "green"),
      (error) => error.message.includes(fixture.testId(missingName)),
    );
    assert.equal((await fixture.ledger()).tdd.owner, "tester");
  });
