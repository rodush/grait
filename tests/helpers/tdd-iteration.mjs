import assert from "node:assert/strict";
import { createTddCliFixture } from "./tdd-cli.mjs";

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
