import { repositoryRules } from "../../scripts/lib/bootstrap.mjs";
import { configureRepositoryRules } from "../../scripts/lib/ruleset-setup.mjs";

export const repo = "acme/service";

export const rules = repositoryRules([{ id: 42, login: "operator" }], 100, null, 7);

const failure = Object.assign(new Error("synthetic-secret-body"), { status: 403 });

export function createRulesetInteractionScenario({
  phase = "activate",
  answers = ["completed"],
  mutate = () => {},
  failedWrite = false,
  verificationFailure = null,
} = {}) {
  const calls = [];
  const logs = [];
  const questions = [];
  const expected = structuredClone(rules).map((rule, index) => ({
    ...rule,
    id: index + 1,
    source: repo,
    enforcement: phase === "stage" && rule.target === "branch" ? "disabled" : "active",
  }));
  mutate(expected);
  let listCalls = 0;
  let writes = 0;
  const api = {
    async list(path) {
      calls.push({ path, method: "GET" });
      listCalls++;
      if (listCalls === 1 && !failedWrite) throw failure;
      if (listCalls > 1 && verificationFailure) throw verificationFailure;
      return expected.map(({ id, name, source, enforcement }) => ({
        id,
        name,
        source,
        enforcement,
      }));
    },
    async request(path, options = {}) {
      calls.push({ path, method: options.method || "GET" });
      if (options.method) {
        writes++;
        throw failure;
      }
      const actual = structuredClone(expected.find(({ id }) => path.endsWith(`/${id}`)));
      if (actual.rules) actual.rules.reverse();
      return { ...actual, node_id: "github-response-metadata", _links: { self: "metadata" } };
    },
  };
  const run = (overrides = {}) =>
    configureRepositoryRules({
      api,
      repo,
      rules,
      phase,
      prompt: async () => {
        questions.push("asked");
        return answers.shift() ?? null;
      },
      log: (message) => logs.push(message),
      ...overrides,
    });
  return { run, calls, logs, questions, writes: () => writes };
}
