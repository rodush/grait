import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapArguments } from "./helpers/setup-fixture.mjs";
import {
  rules,
  createRulesetFallbackFixture,
  assertGuidance,
  assertNoProvisioningDuplicates,
} from "./helpers/ruleset-fallback.mjs";

test("bootstrap ruleset errors display canonical manual configuration and require explicit acknowledgement", async (t) => {
  for (const failureStatus of [403, 422, 503]) {
    const f = await createRulesetFallbackFixture(t, { failureStatus });
    const result = await f.run("bootstrap.mjs", bootstrapArguments);
    assert.notEqual(result.status, 0);
    assertGuidance(result.output);
    const state = await f.state();
    assert.equal(state.variables.find(({ name }) => name === "AUTOMATION_ENABLED").value, "false");
    assert.equal(
      state.variables.find(({ name }) => name === "RULESET_ENFORCEMENT").value,
      "pending",
    );
    assertNoProvisioningDuplicates(state);
  }
});

test("manual ruleset instructions omit legacy merge authority in setup and activation", async (t) => {
  for (const [entry, args] of [
    ["bootstrap.mjs", bootstrapArguments],
    ["activate.mjs", []],
  ]) {
    const f = await createRulesetFallbackFixture(t);
    const result = await f.run(entry, args);
    assert.notEqual(result.status, 0);
    assertGuidance(result.output);
    assert.doesNotMatch(result.output, /Human merge authority/i);
  }
});

test("bootstrap can continue explicitly without rulesets after a failed list or partial write", async (t) => {
  for (const failure of [
    {},
    {
      failurePath: "repos/acme/service/rulesets/3",
      failureMethod: "PUT",
      failureStatus: 422,
    },
  ]) {
    const f = await createRulesetFallbackFixture(t, failure);
    const result = await f.run("bootstrap.mjs", [
      ...bootstrapArguments,
      "--acknowledge-unenforced-rules",
    ]);
    assert.equal(result.status, 0, "Explicit acknowledgement permits automation configuration");
    assertGuidance(result.output);
    const state = await f.state();
    assert.equal(state.variables.find(({ name }) => name === "AUTOMATION_ENABLED").value, "false");
    assert.equal(
      JSON.parse(await f.read("workflow.config.json")).controllerRepository,
      "acme/service",
    );
    assert.equal(
      state.variables.find(({ name }) => name === "RULESET_ENFORCEMENT").value,
      "unenforced",
    );
    assertNoProvisioningDuplicates(state);
  }
});

test("setup --yes does not silently acknowledge unavailable rulesets and can resume the pending setup", async (t) => {
  const f = await createRulesetFallbackFixture(t);
  const args = ["--repo", "acme/service", "--yes", "--no-browser"];
  const pending = await f.run("setup.mjs", args);
  assert.notEqual(pending.status, 0);
  assertGuidance(pending.output);
  assert.equal((await f.state()).pullRequests?.length || 0, 0);
  const resumed = await f.run("setup.mjs", [...args, "--acknowledge-unenforced-rules"]);
  assert.equal(
    resumed.status,
    0,
    "Acknowledged setup resumes without manual cleanup or duplicate provisioning",
  );
  const state = await f.state();
  assert.equal(state.pullRequests.length, 1);
  assertNoProvisioningDuplicates(state);
  assert.equal((await f.localState()).enabled, false);
});

test("activation ruleset failure leaves automation disabled until acknowledged", async (t) => {
  const f = await createRulesetFallbackFixture(t);
  const pending = await f.run("activate.mjs");
  assert.notEqual(pending.status, 0);
  assertGuidance(pending.output);
  assert.equal((await f.localState()).enabled, false);
  assert.equal((await f.localState()).rulesetEnforcement, "pending");
  assert.equal(
    (await f.state()).variables.find(({ name }) => name === "AUTOMATION_ENABLED").value,
    "false",
  );
  const resumed = await f.run("activate.mjs", ["--acknowledge-unenforced-rules"]);
  assert.equal(resumed.status, 0, "Acknowledged unenforced operation must permit activation");
  assert.equal((await f.localState()).enabled, true);
  assert.equal((await f.localState()).rulesetEnforcement, "unenforced");
  assert.equal(
    (await f.state()).variables.find(({ name }) => name === "RULESET_ENFORCEMENT").value,
    "unenforced",
  );
  assert.equal(
    (await f.state()).variables.find(({ name }) => name === "AUTOMATION_ENABLED").value,
    "true",
  );
});

test("setup --activate forwards explicit unenforced acknowledgement to activation", async (t) => {
  const f = await createRulesetFallbackFixture(t, { failureStatus: 503 });
  const result = await f.run("setup.mjs", ["--activate", "--acknowledge-unenforced-rules"]);
  assert.equal(result.status, 0);
  assert.equal((await f.localState()).enabled, true);
});

test("activation can acknowledge missing staged rulesets or a partial activation write", async (t) => {
  for (const failure of [
    { failureStatus: 0, rules: [] },
    {
      failurePath: "repos/acme/service/rulesets/3",
      failureMethod: "PUT",
      failureStatus: 422,
    },
  ]) {
    const f = await createRulesetFallbackFixture(t, failure);
    const result = await f.run("activate.mjs", ["--acknowledge-unenforced-rules"]);
    assert.equal(result.status, 0);
    assertGuidance(result.output);
    assert.equal((await f.localState()).enabled, true);
  }
});

test("unenforced acknowledgement never suppresses unrelated provisioning or activation errors", async (t) => {
  for (const scenario of [
    {
      entry: "bootstrap.mjs",
      args: bootstrapArguments,
      failurePath: "repos/acme/service",
      failureMethod: "PATCH",
      failureStatus: 422,
    },
    {
      entry: "activate.mjs",
      args: [],
      ciRuns: [{ head_sha: "a".repeat(40), conclusion: "failure" }],
      failureStatus: 0,
    },
  ]) {
    const f = await createRulesetFallbackFixture(t, scenario);
    const result = await f.run(scenario.entry, [
      ...scenario.args,
      "--acknowledge-unenforced-rules",
    ]);
    assert.notEqual(result.status, 0);
    assert.equal((await f.localState()).enabled, false);
    assert.equal(
      (await f.state()).variables.find(({ name }) => name === "AUTOMATION_ENABLED").value,
      "false",
    );
  }
});
