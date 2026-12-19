import assert from "node:assert/strict";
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
