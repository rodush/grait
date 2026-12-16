import { validateTddConfig, validateTddExemption } from "./tdd.mjs";
import { createHash } from "node:crypto";
import { validateRoleProfiles } from "./role-profiles.mjs";
import {
  DECISION_ACTIONS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_MAX_READY,
  ERROR_MESSAGES,
  GITHUB_STATES,
  HARNESS,
  REASONING_EFFORTS,
  REVIEW_STATES,
  REVIEW_VERDICTS,
  SUPPORTED_HARNESSES,
} from "./constants.mjs";

const ORCHESTRATOR_REASONING_LEVELS = [
  REASONING_EFFORTS.LOW,
  REASONING_EFFORTS.MEDIUM,
  REASONING_EFFORTS.HIGH,
];
const APPROVED_MAX_IN_PROGRESS = 5;
const APPROVED_MAX_REVIEW_ROUNDS = 10;
const APPROVED_MAX_REPEATED_BLOCKING_REVIEWS = 3;
const REQUIRED_STATUS_COUNT = 5;

/**
 * Computes a stable digest for the supplied workflow data.
 * @param {string} value Serialized workflow data.
 * @returns {string} SHA-256 digest.
 */
export const digest = (value) => createHash("sha256").update(value).digest("hex");
/**
 * Computes the current issue title and body digest.
 * @param {{title: string, body: (string|null)=}} issue GitHub issue.
 * @returns {string} SHA-256 digest of the title and body.
 */
export const issueDigest = (issue) => digest(JSON.stringify([issue.title, issue.body || ""]));
/**
 * Checks whether two GitHub login names refer to the same user.
 * @param {*} a First login.
 * @param {*} b Second login.
 * @returns {boolean} Whether both logins match without regard to case.
 */
export const sameLogin = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
/**
 * Validates and normalizes a positive integer.
 * @param {*} value Candidate integer value.
 * @returns {boolean} Whether the value represents a positive safe integer.
 */
export const positiveInteger = (value) =>
  /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;

/**
 * Parses JSON from the single fenced metadata block with the requested language.
 * @param {string} body Issue comment body.
 * @param {string} name Fenced metadata block language.
 * @returns {*} Parsed metadata value.
 * @throws {Error} If the body does not contain exactly one matching metadata block.
 */
export function parseBlock(body, name) {
  const matches = [
    ...(body || "").matchAll(new RegExp("```" + name + "\\s*\\n([\\s\\S]*?)\\n```", "g")),
  ];
  if (matches.length !== 1) throw new Error(`Expected exactly one ${name} metadata block`);
  return JSON.parse(matches[0][1]);
}

export const defaultMaxReady = DEFAULT_MAX_READY;

/**
 * Loads the required CI check names and publisher IDs.
 * @param {object} config Workflow configuration.
 * @returns {Array<{name: string, appId: number}>} Required CI checks.
 * @throws {Error} If check names or publisher App IDs are invalid or duplicated.
 */
export function requiredChecks(config) {
  const ci = config.ci;
  if (ci === undefined) return [];
  const checks = ci?.requiredChecks;
  if (
    !Array.isArray(checks) ||
    checks.some(
      (check) =>
        typeof check?.name !== "string" ||
        !check.name.trim() ||
        !Number.isSafeInteger(check.appId) ||
        check.appId < 1,
    ) ||
    new Set(checks.map(({ name, appId }) => JSON.stringify([name, appId]))).size !== checks.length
  )
    throw new Error("Configure ci.requiredChecks as unique check names and publisher App IDs");
  return checks;
}

/**
 * Validates the workflow configuration against its schema.
 * @param {object} config Candidate workflow configuration.
 * @returns {object} The validated configuration.
 * @throws {Error} If any required setting or scope is invalid.
 */
export function validateConfig(config) {
  requiredChecks(config);
  if (config.schemaVersion !== 2 || config.execution !== "local")
    throw new Error(
      "Use schema version 2 with local harness execution; follow docs/installation.md to migrate",
    );
  if (
    !config.labels?.admitted ||
    Object.values(config.labels).length !== new Set(Object.values(config.labels)).size
  )
    throw new Error("Distinct admission and control labels are required");
  if (
    !Array.isArray(config.supportedEngines) ||
    config.supportedEngines.length !== SUPPORTED_HARNESSES.length ||
    !SUPPORTED_HARNESSES.every((engine) => config.supportedEngines.includes(engine)) ||
    !config.supportedEngines.includes(config.engine)
  )
    throw new Error("Choose the Codex, Claude Code, or GitHub Copilot CLI local harness");
  if (
    !Number.isInteger(config.maxConcurrentWorkers) ||
    config.maxConcurrentWorkers < 1 ||
    config.maxConcurrentWorkers > DEFAULT_MAX_CONCURRENT_WORKERS
  )
    throw new Error("Configure one to five concurrent local workers");
  if (
    config.maxReady !== undefined &&
    (!Number.isSafeInteger(config.maxReady) || config.maxReady < 1)
  )
    throw new Error("Configure maxReady as a positive safe integer");
  if (!ORCHESTRATOR_REASONING_LEVELS.includes(config.orchestrator?.reasoning))
    throw new Error("Configure the orchestrator reasoning level");
  if (
    config.maxInProgress !== APPROVED_MAX_IN_PROGRESS ||
    config.maxReviewRounds !== APPROVED_MAX_REVIEW_ROUNDS ||
    config.maxRepeatedBlockingReviews !== APPROVED_MAX_REPEATED_BLOCKING_REVIEWS
  ) {
    throw new Error("Workflow limits must match the approved five-story, ten-round policy");
  }
  if (new Set(Object.values(config.statuses)).size !== REQUIRED_STATUS_COUNT)
    throw new Error("Exactly five distinct statuses are required");
  if (
    !Array.isArray(config.allowedWritePaths) ||
    config.allowedWritePaths.some(
      (path) =>
        typeof path !== "string" || path === "**" || path.startsWith("/") || path.includes(".."),
    )
  ) {
    throw new Error("Explicit repository-relative write paths are required");
  }
  for (const pattern of config.allowedWritePaths) {
    if (!/^(?:[\w.-]+\/)*[\w.-]+(?:\/\*\*)?$/.test(pattern))
      throw new Error("Use exact file paths or directory/** write scopes");
    const scope = pattern.replace(/\/\*\*$/, "");
    const directory = pattern.endsWith("/**");
    for (const protectedPath of config.protectedPaths) {
      const protectedRoot = protectedPath.replace(/\/$/, "");
      if (
        scope === protectedRoot ||
        (directory && protectedRoot.startsWith(scope + "/")) ||
        (protectedPath.endsWith("/") && scope.startsWith(protectedRoot + "/"))
      ) {
        throw new Error(`Write scope ${pattern} overlaps protected policy ${protectedPath}`);
      }
    }
  }
  if (config.tdd) {
    validateTddConfig(config);
    if (
      config.engine === HARNESS.COPILOT &&
      Object.values(config.tdd.profiles).some((profile) => profile.model?.includes("/"))
    )
      throw new Error(
        "Copilot profiles must select Copilot-served models, not provider-qualified BYOK models",
      );
  }
  validateRoleProfiles(config.roleProfiles);
  return config;
}

/**
 * Validates the triage assessment for the current issue.
 * @param {object} data Triage assessment payload.
 * @param {object} issue Current GitHub issue.
 * @returns {object} Validated assessment with normalized human-attention data.
 * @throws {Error} If the assessment is stale or incomplete.
 */
export function validateTriage(data, issue) {
  if (data.version !== 1 || data.issue !== issue.number || data.digest !== issueDigest(issue))
    throw new Error("Stale or invalid triage attestation");
  if (
    typeof data.ready !== "boolean" ||
    !Array.isArray(data.blockers) ||
    !Array.isArray(data.questions) ||
    data.questions.some((question) => typeof question !== "string" || !question.trim())
  )
    throw new Error("Invalid triage metadata");
  for (const ref of data.blockers) {
    if (typeof ref !== "string" || !/^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(ref))
      throw new Error("Invalid blocker reference");
  }
  if (issue && data.ready && data.tdd !== undefined) validateTddExemption(data.tdd);
  const checklist = ["scope", "acceptance", "validation", "dependencies", "alignment"];
  if (
    data.ready &&
    (data.questions.length || !checklist.every((key) => data.checklist?.[key] === true))
  ) {
    throw new Error("Ready requires a complete triage checklist and no open questions");
  }
  if (data.humanAttention === undefined) {
    if (!data.questions.length) return data;
    const questions = data.questions.map((question) => question.trim().replace(/\s+/g, " "));
    return {
      ...data,
      humanAttention: {
        blocker: "Triage found unresolved questions that require an operator decision.",
        action: `Answer the triage questions: ${questions.join(" ")}`,
      },
    };
  }
  const { blocker, action } = data.humanAttention || {};
  if (
    data.ready ||
    [blocker, action].some(
      (value) => typeof value !== "string" || !value.trim() || value.length > 1000,
    )
  )
    throw new Error(
      "Human attention requires a blocked assessment and a public blocker and action",
    );
  return {
    ...data,
    humanAttention: {
      blocker: blocker.trim().replace(/\s+/g, " "),
      action: action.trim().replace(/\s+/g, " "),
    },
  };
}

/**
 * Validates the formal review payload and its exact-head metadata.
 * @param {object} data Review metadata payload.
 * @param {object} review GitHub's recorded review.
 * @param {object} context Expected pull request number, commit SHA, and review round.
 * @param {number} context.number Pull request number.
 * @param {string} context.head Exact reviewed commit SHA.
 * @param {number} context.round Expected review round.
 * @returns {object} Validated review payload.
 * @throws {Error} If metadata differs from GitHub's review or the verdict is invalid.
 */
export function validateReview(data, review, { number, head, round }) {
  if (
    data.version !== 1 ||
    data.pr !== number ||
    data.head !== head ||
    review.commit_id !== head ||
    data.round !== round
  ) {
    throw new Error("Review metadata does not match the requested PR revision and round");
  }
  if (!Object.values(REVIEW_VERDICTS).includes(data.verdict))
    throw new Error("Invalid review verdict");
  const expectedState =
    data.verdict === REVIEW_VERDICTS.APPROVE
      ? REVIEW_STATES.APPROVED
      : data.verdict === REVIEW_VERDICTS.REQUEST_CHANGES
        ? REVIEW_STATES.CHANGES_REQUESTED
        : REVIEW_STATES.COMMENTED;
  if (review.state !== expectedState)
    throw new Error("Review verdict differs from GitHub's recorded decision");
  if (
    !Array.isArray(data.blockers) ||
    data.blockers.some((id) => typeof id !== "string" || !id || id.length > 200)
  )
    throw new Error("Invalid blocker IDs");
  if (new Set(data.blockers).size !== data.blockers.length)
    throw new Error("Duplicate blocker IDs");
  if (typeof data.rethink !== "boolean" || typeof data.conflicts !== "boolean")
    throw new Error("Review must state rethink and conflicts explicitly");
  if (
    data.verdict === REVIEW_VERDICTS.APPROVE &&
    (data.blockers.length || data.rethink || data.conflicts)
  )
    throw new Error("Approval cannot contain blocking findings");
  if (
    data.verdict === REVIEW_VERDICTS.REQUEST_CHANGES &&
    !data.blockers.length &&
    !data.rethink &&
    !data.conflicts
  )
    throw new Error("Changes requested requires a blocking reason");
  return data;
}

/**
 * Computes the digest of the proposed repository patch.
 * @param {Array<object>} files Changed pull request files.
 * @returns {string} Stable SHA-256 digest of the patch.
 */
export function patchDigest(files) {
  // Ignore diff line positions so moving an unchanged finding does not reset the loop.
  const changes = files.map((file) => [
    file.filename,
    file.status,
    file.previous_filename || "",
    (file.patch || "")
      .split("\n")
      .filter((line) => line.startsWith("+") || line.startsWith("-"))
      .join("\n"),
    file.sha,
  ]);
  return digest(JSON.stringify(changes.sort((a, b) => a[0].localeCompare(b[0]))));
}

/**
 * Determines whether the automated review loop may continue.
 * @param {Array<object>} history Review and fix history.
 * @param {object} config Workflow limits.
 * @returns {{action: string, reason: string=}} Next review-loop action and optional stop reason.
 */
export function loopDecision(history, config) {
  const current = history.at(-1);
  if (!current) return { action: DECISION_ACTIONS.REVIEW };
  if (current.conflicts)
    return {
      action: DECISION_ACTIONS.PAUSE,
      reason: "Conflicting reviewer instructions require human judgment",
    };
  if (history.length >= config.maxReviewRounds && current.verdict !== REVIEW_VERDICTS.APPROVE)
    return { action: DECISION_ACTIONS.PAUSE, reason: ERROR_MESSAGES.REVIEW_ROUNDS_EXHAUSTED };
  if (current.verdict === REVIEW_VERDICTS.APPROVE) return { action: DECISION_ACTIONS.HUMAN_MERGE };
  if (current.verdict === REVIEW_VERDICTS.COMMENT && !current.blockers.length && !current.rethink)
    return {
      action: DECISION_ACTIONS.PAUSE,
      reason: "Reviewer needs human input or additional evidence",
    };
  if (
    history.at(-2)?.patch !== current.patch &&
    history.slice(0, -2).some((entry) => entry.patch === current.patch)
  )
    return {
      action: DECISION_ACTIONS.PAUSE,
      reason: "A previous code state recurred; automatic changes would oscillate",
    };
  const recent = history.slice(-config.maxRepeatedBlockingReviews);
  if (
    recent.length === config.maxRepeatedBlockingReviews &&
    current.fixAttempts - recent[0].fixAttempts >= 2 &&
    current.blockers.some((id) => recent.every((entry) => entry.blockers.includes(id)))
  ) {
    return {
      action: DECISION_ACTIONS.PAUSE,
      reason: "The same blocking finding survived two fix attempts",
    };
  }
  return { action: current.rethink ? DECISION_ACTIONS.RETHINK : DECISION_ACTIONS.FIX };
}

/**
 * Builds the stable key used to identify a Project story.
 * @param {object} item GitHub Project item.
 * @returns {string|object} Stable issue key, item key, or original item fallback.
 */
export function projectStoryKey(item) {
  const { content } = item;
  const repository = content?.repository?.nameWithOwner;
  if (
    content?.__typename === "Issue" &&
    typeof repository === "string" &&
    positiveInteger(content.number)
  )
    return `issue:${repository.toLowerCase()}#${content.number}`;
  return item.id ? `item:${item.id}` : item;
}

/**
 * Counts the story slots currently available for work.
 * @param {Array<object>} items Active Project items.
 * @param {object} config Workflow status and story-capacity settings.
 * @param {Array<object>} [reviewReservations=[]] Stories still occupying Review capacity.
 * @param {object} [replacing] Story whose existing slot is being reused.
 * @returns {number} Available story slots.
 */
export function availableSlots(items, config, reviewReservations = [], replacing) {
  const occupied = new Set(reviewReservations.map(projectStoryKey));
  for (const item of items) {
    if (
      !item.isArchived &&
      item.content?.__typename !== "PullRequest" &&
      item.status === config.statuses.inProgress
    )
      occupied.add(projectStoryKey(item));
  }
  if (replacing) occupied.delete(projectStoryKey(replacing));
  return Math.max(0, config.maxInProgress - occupied.size);
}

/**
 * Checks whether the blocking issue has been completed.
 * @param {object} issue GitHub issue.
 * @returns {boolean} Whether the issue is closed as completed.
 */
export function dependencyComplete(issue) {
  return (
    issue.state?.toLowerCase() === GITHUB_STATES.CLOSED &&
    (issue.state_reason === GITHUB_STATES.COMPLETED ||
      issue.stateReason === GITHUB_STATES.COMPLETED.toUpperCase())
  );
}

/**
 * Rejects dependency graphs that contain a cycle.
 * @param {Map<string, string[]>} graph Issue keys mapped to their dependencies.
 * @returns {void}
 * @throws {Error} If the dependency graph contains a cycle.
 */
export function assertAcyclic(graph) {
  const visiting = new Set();
  const visited = new Set();
  /**
   * Visits each item in the dependency graph and detects cycles.
   * @param {string} node Issue key to inspect.
   * @returns {void}
   * @throws {Error} If the node participates in a dependency cycle.
   */
  function visit(node) {
    if (visiting.has(node)) throw new Error(`Blocking dependency cycle includes ${node}`);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dependency of graph.get(node) || []) visit(dependency);
    visiting.delete(node);
    visited.add(node);
  }
  for (const node of graph.keys()) visit(node);
}

/**
 * Validates that a pull request title follows Conventional Commits.
 * @param {string} title Pull request title.
 * @returns {boolean} Whether the title follows the accepted format.
 */
export function conventionalTitle(title) {
  return /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-zA-Z0-9._/-]+\))?!?: .+/.test(
    title || "",
  );
}
