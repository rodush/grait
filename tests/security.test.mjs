import test from "node:test";
import assert from "node:assert/strict";
import { createRelease } from "../scripts/lib/release.mjs";
import { repositoryRules } from "../scripts/lib/bootstrap.mjs";

const canonicalRuleset = {
  id: 1,
  name: "Release tag protections",
  source: "org/repo",
  source_type: "Repository",
  target: "tag",
  enforcement: "active",
  conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
  rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }],
};

function releaseFixture({ exists = false, tagType = "commit", tagSha = "verified", ruleset } = {}) {
  const calls = [];
  const rule = ruleset === undefined ? canonicalRuleset : ruleset;
  const api = {
    list: async () => (rule ? [{ id: rule.id, name: rule.name, source: rule.source }] : []),
    request: async (path, options) => {
      calls.push({ path, options });
      if (path.endsWith("/rulesets/1")) return rule;
      if (path.endsWith("/git/refs")) {
        if (exists) throw Object.assign(new Error("Reference already exists"), { status: 422 });
        return {};
      }
      if (path.includes("/git/ref/tags/")) return { object: { type: tagType, sha: tagSha } };
      return {};
    },
  };
  return { api, calls };
}

test("an existing release tag is rejected without changing it or publishing a release", async () => {
  const { api, calls } = releaseFixture({ exists: true });
  await assert.rejects(
    () => createRelease(api, "org/repo", "v1.2.3", "verified"),
    /already exists/,
  );
  assert.deepEqual(
    calls
      .filter(({ options }) => options?.method)
      .map(({ path, options }) => [path, options.method]),
    [["repos/org/repo/git/refs", "POST"]],
  );
});

test("release creates a fresh validated tag with or without a visible bypass list", async () => {
  for (const ruleset of [
    canonicalRuleset,
    {
      ...canonicalRuleset,
      bypass_actors: [{ actor_id: 456, actor_type: "Integration", bypass_mode: "always" }],
    },
    {
      ...canonicalRuleset,
      bypass_actors: [{ actor_id: 42, actor_type: "User", bypass_mode: "always" }],
    },
  ]) {
    const { api, calls } = releaseFixture({ ruleset });
    await assert.doesNotReject(createRelease(api, "org/repo", "v1.2.3", "verified"));
    assert.deepEqual(calls.find((call) => call.path.endsWith("/git/refs")).options.body, {
      ref: "refs/tags/v1.2.3",
      sha: "verified",
    });
    const read = calls.findIndex(({ path }) => path.endsWith("/git/ref/tags/v1.2.3"));
    assert.ok(read > 0 && read < calls.length - 1);
    assert.equal(calls.at(-1).options.body.target_commitish, "verified");
  }
});

test("release refuses to publish unless the fresh tag directly resolves to validated CI commit", async () => {
  for (const resolution of [{ tagSha: "changed" }, { tagType: "tag" }]) {
    const { api, calls } = releaseFixture(resolution);
    await assert.rejects(
      () => createRelease(api, "org/repo", "v1.2.3", "verified"),
      /validated commit/,
    );
    assert.equal(
      calls.some(({ path }) => path.endsWith("/releases")),
      false,
    );
  }
});

test("release refuses to create a tag without active, repository-owned, complete protections", async () => {
  for (const ruleset of [
    null,
    {
      ...canonicalRuleset,
      name: "Immutable release tags",
      bypass_actors: [],
      rules: [{ type: "update" }, { type: "deletion" }],
    },
    { ...canonicalRuleset, source: "org" },
    { ...canonicalRuleset, target: "branch" },
    { ...canonicalRuleset, enforcement: "disabled" },
    { ...canonicalRuleset, conditions: { ref_name: { include: ["refs/tags/v1.*"], exclude: [] } } },
    {
      ...canonicalRuleset,
      conditions: { ref_name: { include: ["refs/tags/v*"], exclude: ["refs/tags/v1.*"] } },
    },
    ...canonicalRuleset.rules.map(({ type }) => ({
      ...canonicalRuleset,
      rules: canonicalRuleset.rules.filter((rule) => rule.type !== type),
    })),
  ]) {
    const { api, calls } = releaseFixture({ ruleset });
    await assert.rejects(() => createRelease(api, "org/repo", "v1.2.3", "verified"));
    assert.ok(calls.every(({ options }) => !options?.method));
  }
});

test("one release ruleset grants the shared bypass to the configured release actors only", () => {
  const actors = [{ id: 42 }, { id: 43 }];
  for (const [appId, bypass] of [
    [456, [{ actor_id: 456, actor_type: "Integration", bypass_mode: "always" }]],
    [null, actors.map(({ id }) => ({ actor_id: id, actor_type: "User", bypass_mode: "always" }))],
  ]) {
    const rules = repositoryRules(actors, 123, appId, 98765).filter(
      ({ target }) => target === "tag",
    );
    assert.equal(rules.length, 1);
    assert.equal(rules[0].name, canonicalRuleset.name);
    assert.deepEqual(rules[0].bypass_actors, bypass);
  }
});
