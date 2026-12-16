import { createInterface } from "node:readline";
import {
  findLegacyReleaseRules,
  findRepositoryRuleset,
  matchesRuleValue,
  releaseTagRulesetName,
} from "./rulesets.mjs";
import { GITHUB_URL, RULESET_ENFORCEMENT_STATES, SETUP_ERROR_CODES } from "./constants.mjs";

/**
 * Creates the error for a paused or incomplete ruleset setup.
 * @returns {Error} Error with the RULESET_SETUP_PENDING code and resume instructions.
 */
function pending() {
  const error = new Error(
    "Ruleset configuration is pending. Rerun the same command after completing the configuration, or add --acknowledge-unenforced-rules to explicitly continue without verified GitHub enforcement. The overall setup --yes flag does not acknowledge this choice.",
  );
  error.code = SETUP_ERROR_CODES.RULESET_SETUP_PENDING;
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
 * @returns {Promise<{enforcement: string}>} Resulting `RULESET_ENFORCEMENT_STATES` value.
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
   * Selects the rules to configure or verify and their expected enforcement.
   * @param {Array<object>} existingRules Rulesets visible to this repository.
   * @returns {Array<object>} Rules to reconcile for this phase.
   */
  const selectRules = (existingRules) =>
    rules.flatMap((rule) => {
      const existing = findRepositoryRuleset(existingRules, repo, rule);
      const stagingBranch = staging && rule.target === "branch";
      if (
        preserveActive &&
        stagingBranch &&
        existing?.enforcement === RULESET_ENFORCEMENT_STATES.ACTIVE
      )
        return [];
      return [
        {
          ...rule,
          enforcement: stagingBranch
            ? existing?.enforcement || RULESET_ENFORCEMENT_STATES.DISABLED
            : RULESET_ENFORCEMENT_STATES.ACTIVE,
        },
      ];
    });

  const rulesetsPath = `repos/${repo}/rulesets`;
  const managesReleaseTags = rules.some((rule) => rule.name === releaseTagRulesetName);
  let expected = selectRules([]);
  let failure;
  try {
    const existingRules = await api.list(rulesetsPath);
    expected = selectRules(existingRules);
    const legacy = managesReleaseTags ? await findLegacyReleaseRules(api, repo, existingRules) : [];
    for (const rule of expected) {
      const existing = findRepositoryRuleset(existingRules, repo, rule);
      const migratingReleaseTags = rule.name === releaseTagRulesetName && legacy.length > 0;
      if (!existing && !staging && !migratingReleaseTags) throw new Error("Missing staged ruleset");
      const saved = await api.request(existing ? `${rulesetsPath}/${existing.id}` : rulesetsPath, {
        method: existing ? "PUT" : "POST",
        body: rule,
      });
      // Keep both legacy restrictions in place until the replacement is verified.
      if (migratingReleaseTags) {
        const id = (existing ?? saved)?.id;
        if (!Number.isSafeInteger(id) || id < 1)
          throw new Error("Missing consolidated release tag ruleset ID");
        const actual = await api.request(`${rulesetsPath}/${id}`);
        if (!matchesRuleValue(actual, rule))
          throw new Error("Consolidated release tag ruleset could not be verified");
        for (const retired of legacy) {
          await api.request(`${rulesetsPath}/${retired.id}`, { method: "DELETE" });
        }
      }
    }
    return {
      enforcement:
        phase === "stage" ? RULESET_ENFORCEMENT_STATES.STAGED : RULESET_ENFORCEMENT_STATES.ACTIVE,
    };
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
    log(`Manual configuration: ${GITHUB_URL}/${repo}/settings/rules`);
    log(
      preserveActive
        ? "Keep existing active branch rulesets in place during staging. Use the branch ruleset JSON below only if that ruleset is missing or inactive. Create or update each tag ruleset using its JSON below."
        : "Create or update each named ruleset using the exact JSON configuration below (import each object separately), including its enforcement setting. Branch rules remain staged until activation.",
    );
    for (const rule of expected) log(JSON.stringify(rule, null, 2));
    if (managesReleaseTags)
      log(
        "For a release tag migration, verify Release tag protections is active with the configured bypass and all three rules before removing the legacy Release tag creation and Immutable release tags rulesets that match the original GRAIT definitions.",
      );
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
          const existingRules = await api.list(rulesetsPath);
          if (preserveActive) expected = selectRules(existingRules);
          for (const rule of expected) {
            const existing = findRepositoryRuleset(existingRules, repo, rule);
            if (!existing) throw new Error("Missing manually configured ruleset");
            const actual = await api.request(`${rulesetsPath}/${existing.id}`);
            if (!matchesRuleValue(actual, rule))
              throw new Error("Manual ruleset configuration differs");
          }
          if (managesReleaseTags && (await findLegacyReleaseRules(api, repo, existingRules)).length)
            throw new Error("Legacy release tag rulesets remain configured");
          log("Manual ruleset configuration verified.");
          return {
            enforcement:
              phase === "stage"
                ? RULESET_ENFORCEMENT_STATES.STAGED
                : RULESET_ENFORCEMENT_STATES.ACTIVE,
          };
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
  return { enforcement: RULESET_ENFORCEMENT_STATES.UNENFORCED };
}
