import { sameLogin } from "./policy.mjs";

export const releaseTagRulesetName = "Release tag protections";
export const releaseTagPolicy = {
  target: "tag",
  enforcement: "active",
  conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
  rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }],
};

/**
 * Checks the source of a ruleset in a repository's GitHub ruleset listing.
 * @param {object} ruleset Listed ruleset metadata.
 * @param {string} repo Expected owner/repository.
 * @returns {boolean} Whether the ruleset belongs to this repository.
 */
function repositoryOwnsRuleset(ruleset, repo) {
  return (
    (ruleset.source_type === undefined || ruleset.source_type === "Repository") &&
    sameLogin(ruleset.source, repo)
  );
}

/**
 * Finds a managed ruleset by its name, source and target.
 * @param {Array<object>} rulesets Listed rulesets.
 * @param {string} repo Expected owner/repository.
 * @param {{name: string, target: string}} rule Desired rule.
 * @returns {object|undefined} Matching ruleset metadata.
 */
export function findRepositoryRuleset(rulesets, repo, rule) {
  return rulesets.find(
    (item) =>
      item.name === rule.name &&
      (item.target === undefined || item.target === rule.target) &&
      repositoryOwnsRuleset(item, repo),
  );
}

/**
 * Compares rule values, including unordered array values.
 * @param {*} actual Observed rule value.
 * @param {*} expected Required rule value.
 * @returns {boolean} Whether both values match recursively.
 */
export function matchesRuleValue(actual, expected) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const remaining = [...actual];
    return expected.every((value) => {
      const index = remaining.findIndex((candidate) => matchesRuleValue(candidate, value));
      if (index < 0) return false;
      remaining.splice(index, 1);
      return true;
    });
  }
  if (expected && typeof expected === "object")
    return (
      actual &&
      typeof actual === "object" &&
      !Array.isArray(actual) &&
      Object.entries(expected).every(([key, value]) => matchesRuleValue(actual[key], value))
    );
  return actual === expected;
}

const legacyReleaseRules = {
  "Release tag creation": { rules: [{ type: "creation" }] },
  "Immutable release tags": {
    bypass_actors: [],
    rules: [{ type: "update" }, { type: "deletion" }],
  },
};

/**
 * Checks whether the creation ruleset uses the bypass modes emitted by legacy GRAIT.
 * @param {Array<object>|undefined} actors Configured bypass actors.
 * @returns {boolean} Whether the ruleset names one integration or human operators.
 */
function hasLegacyCreationBypass(actors) {
  if (
    !Array.isArray(actors) ||
    !actors.length ||
    !actors.every(
      (actor) =>
        Number.isSafeInteger(actor?.actor_id) &&
        actor.actor_id > 0 &&
        actor.bypass_mode === "always",
    )
  )
    return false;
  return (
    (actors.length === 1 && actors[0].actor_type === "Integration") ||
    actors.every((actor) => actor.actor_type === "User")
  );
}

/**
 * Identifies the obsolete repository-owned release rulesets by their policy, including their name.
 * @param {{request: function(string):Promise.<object>}} api Client for reading ruleset details.
 * @param {string} repo Repository name in owner/name form.
 * @param {Array<object>} rulesets Listed rulesets.
 * @returns {Promise<Array<object>>} Legacy tag ruleset metadata.
 */
export async function findLegacyReleaseRules(api, repo, rulesets) {
  const legacy = [];
  for (const candidate of rulesets) {
    if (
      !Object.hasOwn(legacyReleaseRules, candidate.name) ||
      (candidate.target !== undefined && candidate.target !== "tag") ||
      !repositoryOwnsRuleset(candidate, repo)
    )
      continue;
    const actual = await api.request(`repos/${repo}/rulesets/${candidate.id}`);
    if (
      (actual.name === undefined || actual.name === candidate.name) &&
      (candidate.name !== "Release tag creation" ||
        hasLegacyCreationBypass(actual.bypass_actors)) &&
      matchesRuleValue(actual, {
        target: releaseTagPolicy.target,
        conditions: releaseTagPolicy.conditions,
        ...legacyReleaseRules[candidate.name],
      })
    )
      legacy.push(candidate);
  }
  return legacy;
}
