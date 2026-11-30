import { validateTddConfig, validateTddExemption } from "./tdd.mjs";
import { createHash } from "node:crypto";
import { validateRoleProfiles } from "./role-profiles.mjs";

export const digest = /** Computes a stable digest for the supplied workflow data. */ (value) =>
  createHash("sha256").update(value).digest("hex");
export const issueDigest = /** Computes the current issue title and body digest. */ (issue) =>
  digest(JSON.stringify([issue.title, issue.body || ""]));
export const sameLogin = /** Checks whether two GitHub login names refer to the same user. */ (
  a,
  b,
) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
export const positiveInteger = /** Validates and normalizes a positive integer. */ (value) =>
  /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;

/** Parses a native issue blocker reference. */
export function parseBlock(body, name) {
  const matches = [
    ...(body || "").matchAll(new RegExp("```" + name + "\\s*\\n([\\s\\S]*?)\\n```", "g")),
  ];
  if (matches.length !== 1) throw new Error(`Expected exactly one ${name} metadata block`);
  return JSON.parse(matches[0][1]);
}

export const defaultMaxReady = 5;

/** Loads the required CI check names and publisher IDs. */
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
    new Set(
      checks.map(
        ({ name, appId }) =>
          JSON.stringify([name, appId]),
      ),
    ).size !== checks.length
  )
    throw new Error("Configure ci.requiredChecks as unique check names and publisher App IDs");
  return checks;
}

/** Validates the workflow configuration against its schema. */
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
    config.supportedEngines.length !== 3 ||
    !["codex", "claude", "copilot"].every(
      (engine) =>
        config.supportedEngines.includes(engine),
    ) ||
    !config.supportedEngines.includes(config.engine)
  )
    throw new Error("Choose the Codex, Claude Code, or GitHub Copilot CLI local harness");
  if (
    !Number.isInteger(config.maxConcurrentWorkers) ||
    config.maxConcurrentWorkers < 1 ||
    config.maxConcurrentWorkers > 5
  )
    throw new Error("Configure one to five concurrent local workers");
  if (
    config.maxReady !== undefined &&
    (!Number.isSafeInteger(config.maxReady) || config.maxReady < 1)
  )
    throw new Error("Configure maxReady as a positive safe integer");
  if (!["low", "medium", "high"].includes(config.orchestrator?.reasoning))
    throw new Error("Configure the orchestrator reasoning level");
  if (
    config.maxInProgress !== 5 ||
    config.maxReviewRounds !== 10 ||
    config.maxRepeatedBlockingReviews !== 3
  ) {
    throw new Error("Workflow limits must match the approved five-story, ten-round policy");
  }
  if (new Set(Object.values(config.statuses)).size !== 5)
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
      config.engine === "copilot" &&
      Object.values(config.tdd.profiles).some(
        (profile) =>
          profile.model?.includes("/"),
      )
    )
      throw new Error(
        "Copilot profiles must select Copilot-served models, not provider-qualified BYOK models",
      );
  }
  validateRoleProfiles(config.roleProfiles);
  return config;
}

/** Validates the triage assessment for the current issue. */
export function validateTriage(data, issue) {
  if (data.version !== 1 || data.issue !== issue.number || data.digest !== issueDigest(issue))
    throw new Error("Stale or invalid triage attestation");
  if (
    typeof data.ready !== "boolean" ||
    !Array.isArray(data.blockers) ||
    !Array.isArray(data.questions) ||
    data.questions.some(
      (question) =>
        typeof question !== "string" || !question.trim(),
    )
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
    (data.questions.length ||
      !checklist.every(
        (key) =>
          data.checklist?.[key] === true,
      ))
  ) {
    throw new Error("Ready requires a complete triage checklist and no open questions");
  }
  if (data.humanAttention === undefined) {
    if (!data.questions.length) return data;
    const questions = data.questions.map(
      (question) =>
        question.trim().replace(/\s+/g, " "),
    );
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

/** Validates the formal review payload and its exact-head metadata. */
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
  if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(data.verdict))
    throw new Error("Invalid review verdict");
  const expectedState =
    data.verdict === "APPROVE"
      ? "APPROVED"
      : data.verdict === "REQUEST_CHANGES"
        ? "CHANGES_REQUESTED"
        : "COMMENTED";
  if (review.state !== expectedState)
    throw new Error("Review verdict differs from GitHub's recorded decision");
  if (
    !Array.isArray(data.blockers) ||
    data.blockers.some(
      (id) =>
        typeof id !== "string" || !id || id.length > 200,
    )
  )
    throw new Error("Invalid blocker IDs");
  if (new Set(data.blockers).size !== data.blockers.length)
    throw new Error("Duplicate blocker IDs");
  if (typeof data.rethink !== "boolean" || typeof data.conflicts !== "boolean")
    throw new Error("Review must state rethink and conflicts explicitly");
  if (data.verdict === "APPROVE" && (data.blockers.length || data.rethink || data.conflicts))
    throw new Error("Approval cannot contain blocking findings");
  if (
    data.verdict === "REQUEST_CHANGES" &&
    !data.blockers.length &&
    !data.rethink &&
    !data.conflicts
  )
    throw new Error("Changes requested requires a blocking reason");
  return data;
}

/** Computes the digest of the proposed repository patch. */
export function patchDigest(files) {
  // Ignore diff line positions so moving an unchanged finding does not reset the loop.
  const changes = files.map(
    (file) => [
      file.filename,
      file.status,
      file.previous_filename || "",
      (file.patch || "")
        .split("\n")
        .filter(
          (line) =>
            line.startsWith("+") || line.startsWith("-"),
        )
        .join("\n"),
      file.sha,
    ],
  );
  return digest(
    JSON.stringify(
      changes.sort(
        (a, b) =>
          a[0].localeCompare(b[0]),
      ),
    ),
  );
}

/** Determines whether the automated review loop may continue. */
export function loopDecision(history, config) {
  const current = history.at(-1);
  if (!current) return { action: "review" };
  if (current.conflicts)
    return { action: "pause", reason: "Conflicting reviewer instructions require human judgment" };
  if (history.length >= config.maxReviewRounds && current.verdict !== "APPROVE")
    return { action: "pause", reason: "Ten review rounds exhausted" };
  if (current.verdict === "APPROVE") return { action: "human-merge" };
  if (current.verdict === "COMMENT" && !current.blockers.length && !current.rethink)
    return { action: "pause", reason: "Reviewer needs human input or additional evidence" };
  if (
    history.at(-2)?.patch !== current.patch &&
    history
      .slice(0, -2)
      .some(
        (entry) =>
          entry.patch === current.patch,
      )
  )
    return {
      action: "pause",
      reason: "A previous code state recurred; automatic changes would oscillate",
    };
  const recent = history.slice(-config.maxRepeatedBlockingReviews);
  if (
    recent.length === config.maxRepeatedBlockingReviews &&
    current.fixAttempts - recent[0].fixAttempts >= 2 &&
    current.blockers.some(
      (id) =>
        recent.every(
          (entry) =>
            entry.blockers.includes(id),
        ),
    )
  ) {
    return { action: "pause", reason: "The same blocking finding survived two fix attempts" };
  }
  return { action: current.rethink ? "rethink" : "fix" };
}

/** Builds the stable key used to identify a Project story. */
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

/** Counts the story slots currently available for work. */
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

/** Checks whether the blocking issue has been completed. */
export function dependencyComplete(issue) {
  return (
    issue.state?.toLowerCase() === "closed" &&
    (issue.state_reason === "completed" || issue.stateReason === "COMPLETED")
  );
}

/** Rejects dependency graphs that contain a cycle. */
export function assertAcyclic(graph) {
  const visiting = new Set();
  const visited = new Set();
  /** Visits each item in the dependency graph and detects cycles. */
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

/** Validates that a pull request title follows Conventional Commits. */
export function conventionalTitle(title) {
  return /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-zA-Z0-9._/-]+\))?!?: .+/.test(
    title || "",
  );
}
