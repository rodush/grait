import assert from "node:assert/strict";
import { repositoryRules } from "../../scripts/lib/bootstrap.mjs";
import { configureRepositoryRules } from "../../scripts/lib/ruleset-setup.mjs";

const repo = "acme/service";

const restrictions = ["creation", "deletion", "update"];

const releaseConditions = { ref_name: { include: ["refs/tags/v*"], exclude: [] } };

export const humanBypass = [{ actor_id: 42, actor_type: "User", bypass_mode: "always" }];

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

export const formerCreation = {
  ...unrelated,
  id: 2,
  conditions: releaseConditions,
};

export const formerImmutability = {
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

export function createRulesetMigrationScenario({ phase = "stage", releaseApp = null } = {}) {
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

export function assertContinuouslyProtected(snapshots) {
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

export function assertConsolidated(policies, bypass) {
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
