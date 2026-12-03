import { createInterface } from "node:readline";
import { sameLogin } from "./policy.mjs";

/**
 * Creates the error for a paused or incomplete ruleset setup.
 * @returns {Error} Error with the RULESET_SETUP_PENDING code and resume instructions.
 */
function pending() {
  const error = new Error(
    "Ruleset configuration is pending. Rerun the same command after completing the configuration, or add --acknowledge-unenforced-rules to explicitly continue without verified GitHub enforcement. The overall setup --yes flag does not acknowledge this choice.",
  );
  error.code = "RULESET_SETUP_PENDING";
  return error;
}

/**
 * Prompts the operator for the ruleset setup decision.
 * @returns {Promise<string|null>} Operator input, or null if no answer is available.
 */
async function ask() {
  if (!process.stdin.isTTY) return null;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((resolve) => {
      terminal.once("close", () => resolve(null));
      terminal.once("SIGINT", () => terminal.close());
      terminal.question(
        "Complete the configuration, then type completed to verify it; type continue to acknowledge unenforced rules, or pause to resume later: ",
        resolve,
      );
    });
  } finally {
    terminal.close();
  }
}

// GitHub adds response metadata and may return rule arrays in a different order.
/**
 * Compares GitHub ruleset data against the expected values, ignoring extra object fields and array order.
 * @param {*} actual Ruleset response or nested value.
 * @param {*} expected Expected ruleset definition or nested value.
 * @returns {boolean|number|0n|""|null|undefined} True when matched, or a falsy value when unmatched.
 */
function matches(actual, expected) {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((value) => actual.some((item) => matches(item, value)))
    );
  if (expected && typeof expected === "object")
    return (
      actual &&
      typeof actual === "object" &&
      Object.entries(expected).every(([key, value]) => matches(actual[key], value))
    );
  return actual === expected;
}

/**
 * Configures branch and tag rulesets, with a manual verification or acknowledgement path after an API failure.
 * @param {object} options Ruleset configuration and setup controls.
 * @param {GitHub} options.api GitHub client for ruleset operations.
 * @param {string} options.repo Repository name in owner/name form.
 * @param {Array<{name: string, target: string}>} options.rules Desired GitHub ruleset definitions.
 * @param {"stage"|"activate"} options.phase Setup phase.
 * @param {boolean} [options.preserveActiveBranchRules=false] Keep existing active branch rules while staging packaged setup.
 * @param {boolean} [options.acknowledgeUnenforced=false] Whether the operator explicitly accepts unverified enforcement.
 * @param {function():Promise.<(string|null)>} [options.prompt=ask] Prompts for the manual fallback decision.
 * @param {function(string):void} [options.log=console.log] Receives setup diagnostics and instructions.
 * @returns {Promise<{enforcement: "staged"|"active"|"unenforced"}>} Resulting enforcement state.
 */
export async function configureRepositoryRules({
  api,
  repo,
  rules,
  phase,
  preserveActiveBranchRules = false,
  acknowledgeUnenforced = false,
  prompt = ask,
  log = console.log,
}) {
  if (!["stage", "activate"].includes(phase)) throw new Error("Invalid ruleset setup phase");
  const staging = phase === "stage";
  const preserveActive = staging && preserveActiveBranchRules;

  /**
   * Finds the named ruleset owned by this repository.
   * @param {{name: string}} rule Desired ruleset.
   * @param {Array<object>} existingRules Rulesets visible to this repository.
   * @returns {object|undefined} Matching repository-owned ruleset.
   */
  const findRuleset = (rule, existingRules) =>
    existingRules.find((item) => item.name === rule.name && sameLogin(item.source, repo));

  /**
   * Selects the rules to configure or verify and their expected enforcement.
   * @param {Array<object>} existingRules Rulesets visible to this repository.
   * @returns {Array<object>} Rules to reconcile for this phase.
   */
  const selectRules = (existingRules) =>
    rules.flatMap((rule) => {
      const existing = findRuleset(rule, existingRules);
      const stagingBranch = staging && rule.target === "branch";
      if (preserveActive && stagingBranch && existing?.enforcement === "active") return [];
      return [
        {
          ...rule,
          enforcement: stagingBranch ? existing?.enforcement || "disabled" : "active",
        },
      ];
    });

  let expected = selectRules([]);
  let failure;
  try {
    const existingRules = await api.list(`repos/${repo}/rulesets`);
    expected = selectRules(existingRules);
    for (const rule of expected) {
      const existing = findRuleset(rule, existingRules);
      if (!existing && phase === "activate") throw new Error("Missing staged ruleset");
      await api.request(
        existing ? `repos/${repo}/rulesets/${existing.id}` : `repos/${repo}/rulesets`,
        { method: existing ? "PUT" : "POST", body: rule },
      );
    }
    return { enforcement: phase === "stage" ? "staged" : "active" };
  } catch (error) {
    failure = error;
  }

  /**
   * Prints the ruleset failure and instructions for manual configuration.
   * @param {{status: number=}|undefined} error Failure from GitHub or local ruleset verification.
   * @returns {void}
   */
  const explain = (error) => {
    const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599;
    log(
      status
        ? `GitHub ruleset configuration returned HTTP ${error.status}.`
        : "GitHub ruleset configuration could not be completed or verified.",
    );
    log(`Manual configuration: https://github.com/${repo}/settings/rules`);
    log(
      preserveActive
        ? "Keep existing active branch rulesets in place during staging. Use the branch ruleset JSON below only if that ruleset is missing or inactive. Create or update each tag ruleset using its JSON below."
        : "Create or update each named ruleset using the exact JSON configuration below (import each object separately), including its enforcement setting. Branch rules remain staged until activation.",
    );
    for (const rule of expected) log(JSON.stringify(rule, null, 2));
    log(
      "GitHub Free private repositories do not support rulesets through the API or settings UI. If unavailable, you may explicitly continue without verified GitHub enforcement; rulesets can be configured later on a supported plan. Other errors may require correcting permissions, configuration, or connectivity before retrying.",
    );
    log(
      "Human approval and merge remain mandatory: agents must never merge PRs or release. Continuing does not verify server-side enforcement; some rules may already have been applied.",
    );
    log(
      "To deliberately continue without verified rulesets in a noninteractive session, rerun the same command with --acknowledge-unenforced-rules. The overall setup --yes flag only accepts the original plan and does not acknowledge unenforced rules.",
    );
  };
  explain(failure);
  if (!acknowledgeUnenforced) {
    for (;;) {
      const answer = (await prompt())?.trim().toLowerCase();
      if (answer === "continue") break;
      if (answer === "completed") {
        try {
          const existingRules = await api.list(`repos/${repo}/rulesets`);
          if (preserveActive) expected = selectRules(existingRules);
          for (const rule of expected) {
            const existing = findRuleset(rule, existingRules);
            if (!existing) throw new Error("Missing manually configured ruleset");
            const actual = await api.request(`repos/${repo}/rulesets/${existing.id}`);
            if (!matches(actual, rule)) throw new Error("Manual ruleset configuration differs");
          }
          log("Manual ruleset configuration verified.");
          return { enforcement: phase === "stage" ? "staged" : "active" };
        } catch (error) {
          explain(error);
        }
      } else if (!answer || answer === "pause") {
        throw pending();
      } else {
        log("Choose completed, continue, or pause. No acknowledgement has been recorded.");
      }
    }
  }
  log(
    "Explicit acknowledgement received: continuing with unenforced rules (GitHub enforcement is not fully verified). Human approval and human merge are still required; agents never merge or release.",
  );
  return { enforcement: "unenforced" };
}
