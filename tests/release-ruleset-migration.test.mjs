import test from "node:test";
import assert from "node:assert/strict";
import {
  humanBypass,
  formerCreation,
  formerImmutability,
  createRulesetMigrationScenario,
  assertContinuouslyProtected,
  assertConsolidated,
} from "./helpers/release-ruleset-migration.mjs";

test("setup migrates both legacy release rules without any enforcement gap and reuses the result", async () => {
  const f = createRulesetMigrationScenario();
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  const id = assertConsolidated(f.policies, humanBypass);
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  assert.equal(assertConsolidated(f.policies, humanBypass), id);
});

test("activation migrates legacy staged rules using the configured release App", async () => {
  const f = createRulesetMigrationScenario({ phase: "activate", releaseApp: "456" });
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  assertConsolidated(f.policies, [
    { actor_id: 456, actor_type: "Integration", bypass_mode: "always" },
  ]);
});

test("a failed consolidated write retains both existing protections for a retry", async () => {
  const f = createRulesetMigrationScenario();
  f.failNext(({ body }) => body?.name === "Release tag protections");
  await assert.rejects(f.run, { code: "RULESET_SETUP_PENDING" });
  assert.deepEqual(
    f.policies.find(({ id }) => id === formerCreation.id),
    formerCreation,
  );
  assert.deepEqual(
    f.policies.find(({ id }) => id === formerImmutability.id),
    formerImmutability,
  );
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  assertConsolidated(f.policies, humanBypass);
});

test("a retry after legacy cleanup fails keeps the consolidated ruleset active and removes remnants", async () => {
  const f = createRulesetMigrationScenario();
  f.failNext(({ method }) => method === "DELETE");
  await assert.rejects(f.run, { code: "RULESET_SETUP_PENDING" });
  assertContinuouslyProtected(f.snapshots);
  const consolidated = f.policies.find(({ name }) => name === "Release tag protections");
  assert.ok(consolidated);
  assert.equal(consolidated.enforcement, "active");
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  assert.equal(assertConsolidated(f.policies, humanBypass), consolidated.id);
});
