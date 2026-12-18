export const canonicalRuleset = {
  id: 1,
  name: "Release tag protections",
  source: "org/repo",
  source_type: "Repository",
  target: "tag",
  enforcement: "active",
  conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
  rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }],
};

export function createReleaseFixture({
  exists = false,
  tagType = "commit",
  tagSha = "verified",
  ruleset,
} = {}) {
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
