import test from "node:test";
import assert from "node:assert/strict";
import { repositoryRules } from "../scripts/lib/bootstrap.mjs";
import { configureRepositoryRules } from "../scripts/lib/ruleset-setup.mjs";

const repo = "acme/service";
const restrictions = ["creation", "deletion", "update"];
const releaseConditions = { ref_name: { include: ["refs/tags/v*"], exclude: [] } };
const humanBypass = [{ actor_id: 42, actor_type: "User", bypass_mode: "always" }];
const branch = {
  ...repositoryRules([{ id: 42 }], 100, null, 7)[0],
  id: 1,
  source: repo,
  source_type: "Repository",
};
const unrelated = {
  id: 9,
  source: repo,
  source_type: "Repository",
  name: "Release tag creation",
  target: "tag",
  enforcement: "active",
  bypass_actors: humanBypass,
  conditions: { ref_name: { include: ["refs/tags/archive-*"], exclude: [] } },
  rules: [{ type: "creation" }],
};
const formerCreation = {
  ...unrelated,
  id: 2,
  conditions: releaseConditions,
};
const formerImmutability = {
  ...formerCreation,
  id: 3,
  name: "Immutable release tags",
  bypass_actors: [],
  rules: [{ type: "update" }, { type: "deletion" }],
};
const inherited = {
  ...formerImmutability,
  id: 10,
  source: "acme",
  source_type: "Organization",
  conditions: unrelated.conditions,
};

function scenario({ phase = "stage", releaseApp = null } = {}) {
  const policies = structuredClone([
    branch,
    formerCreation,
    formerImmutability,
    unrelated,
    inherited,
  ]);
  const snapshots = [];
  let nextId = 20;
  let failure;
  const basePath = `repos/${repo}/rulesets`;
  const api = {
    async list(path) {
      assert.equal(path.split("?")[0], basePath);
      return policies
        .filter((rule) => !path.includes("includes_parents=false") || rule.source === repo)
        .map(({ id, name, source, source_type, target, enforcement }) => ({
          id,
          name,
          source,
          source_type,
          target,
          enforcement,
        }));
    },
    async request(path, { method = "GET", body } = {}) {
      const index = policies.findIndex(
        (policy) => path.split("?")[0] === `${basePath}/${policy.id}`,
      );
      if (method === "GET" && index >= 0) return structuredClone(policies[index]);
      if (failure?.({ method, body, policy: policies[index] })) {
        failure = undefined;
        throw Object.assign(new Error("Synthetic interrupted migration"), { status: 503 });
      }
      if (method === "POST" && path === basePath) {
        policies.push({ ...body, id: nextId++, source: repo, source_type: "Repository" });
      } else if (method === "PUT" && index >= 0) {
        policies[index] = { ...policies[index], ...body };
      } else if (method === "DELETE" && index >= 0) {
        policies.splice(index, 1);
      } else {
        throw Object.assign(new Error("Unexpected ruleset request"), { status: 404 });
      }
      snapshots.push(structuredClone(policies));
      return structuredClone(method === "POST" ? policies.at(-1) : policies[index]);
    },
  };
  return {
    policies,
    snapshots,
    failNext: (predicate) => (failure = predicate),
    run: () =>
      configureRepositoryRules({
        api,
        repo,
        rules: repositoryRules([{ id: 42 }], 100, releaseApp, 7),
        phase,
        preserveActiveBranchRules: true,
        prompt: async () => "pause",
        log: () => {},
      }),
  };
}

function assertContinuouslyProtected(snapshots) {
  for (const snapshot of snapshots) {
    const enforced = new Set(
      snapshot
        .filter(
          ({ target, enforcement, conditions }) =>
            target === "tag" &&
            enforcement === "active" &&
            conditions?.ref_name?.include.includes("refs/tags/v*") &&
            conditions.ref_name.exclude.length === 0,
        )
        .flatMap(({ rules }) => rules.map(({ type }) => type)),
    );
    for (const restriction of restrictions)
      assert.ok(enforced.has(restriction), `Outside writers must remain subject to ${restriction}`);
  }
}

function assertConsolidated(policies, bypass) {
  assert.deepEqual(
    policies.find(({ id }) => id === unrelated.id),
    unrelated,
  );
  assert.deepEqual(
    policies.find(({ id }) => id === inherited.id),
    inherited,
  );
  const release = policies.filter(
    ({ source, target, conditions }) =>
      source === repo && target === "tag" && conditions?.ref_name?.include.includes("refs/tags/v*"),
  );
  assert.equal(release.length, 1);
  assert.equal(release[0].name, "Release tag protections");
  assert.equal(release[0].enforcement, "active");
  assert.deepEqual(release[0].conditions, releaseConditions);
  assert.deepEqual(release[0].rules.map(({ type }) => type).sort(), restrictions);
  assert.deepEqual(release[0].bypass_actors, bypass);
  return release[0].id;
}

test("setup migrates both legacy release rules without any enforcement gap and reuses the result", async () => {
  const f = scenario();
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  const id = assertConsolidated(f.policies, humanBypass);
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  assert.equal(assertConsolidated(f.policies, humanBypass), id);
});

test("activation migrates legacy staged rules using the configured release App", async () => {
  const f = scenario({ phase: "activate", releaseApp: "456" });
  await assert.doesNotReject(f.run);
  assertContinuouslyProtected(f.snapshots);
  assertConsolidated(f.policies, [
    { actor_id: 456, actor_type: "Integration", bypass_mode: "always" },
  ]);
});

test("a failed consolidated write retains both existing protections for a retry", async () => {
  const f = scenario();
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
  const f = scenario();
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
