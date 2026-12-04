import {
  findRepositoryRuleset,
  matchesRuleValue,
  releaseTagPolicy,
  releaseTagRulesetName,
} from "./rulesets.mjs";

/**
 * Creates the requested release from the verified source revision.
 * @param {{list: function(string):Promise.<object[]>, request: function(string, object=):Promise.<object>}} api GitHub API client.
 * @param {string} repo Repository name in owner/name form.
 * @param {string} version Release tag and name.
 * @param {string} sha Verified source commit SHA.
 * @returns {Promise<object>} Created GitHub release.
 */
export async function createRelease(api, repo, version, sha) {
  const rulesetsPath = `repos/${repo}/rulesets`;
  const rules = await api.list(rulesetsPath);
  const protection = findRepositoryRuleset(rules, repo, {
    name: releaseTagRulesetName,
    target: releaseTagPolicy.target,
  });
  if (!protection) throw new Error("Release tag protection is not configured");
  const rule = await api.request(`${rulesetsPath}/${protection.id}`);
  // GitHub only exposes bypass actors to credentials with ruleset write access.
  if (!matchesRuleValue(rule, releaseTagPolicy))
    throw new Error("Release tags must actively restrict creation, updates, and deletion");
  await api.request(`repos/${repo}/git/refs`, {
    method: "POST",
    body: { ref: `refs/tags/${version}`, sha },
  }); // GitHub rejects an existing ref; never delete, reuse or overwrite it.
  const ref = await api.request(`repos/${repo}/git/ref/tags/${encodeURIComponent(version)}`);
  if (ref.object?.type !== "commit" || ref.object.sha !== sha)
    throw new Error("Release tag does not point to the validated commit");
  return api.request(`repos/${repo}/releases`, {
    method: "POST",
    body: {
      tag_name: version,
      target_commitish: sha,
      name: version,
      generate_release_notes: true,
      draft: false,
      prerelease: version.includes("-"),
    },
  });
}
