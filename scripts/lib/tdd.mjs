import { matchesGlob } from "node:path";
import { digest } from "./policy.mjs";
import {
  ASSERTION_FAILURE_KIND,
  MAX_REPORTED_INFRASTRUCTURE_ERRORS,
  MIN_CORRECTION_CYCLE,
  ROLES,
  TDD_ROLES,
  TDD_STAGES,
} from "./constants.mjs";
import { issueBranch } from "./naming.mjs";

/**
 * Validates a repository path pattern and extracts its fixed path prefix.
 * @param {string} pattern Exact path or directory-wide path pattern.
 * @returns {string} Path without a trailing recursive glob.
 * @throws {Error} If the pattern is invalid or escapes the repository.
 */
function root(pattern) {
  if (
    typeof pattern !== "string" ||
    !/^(?:[\w.-]+\/)*[\w.-]+(?:\/\*\*)?$/.test(pattern) ||
    pattern.includes("..")
  )
    throw new Error("TDD paths must be exact repository paths or directory/** scopes");
  return pattern.replace(/\/\*\*$/, "");
}

/**
 * Checks whether a file path matches the configured path pattern.
 * @param {string} path Repository-relative file path.
 * @param {string} pattern Exact path or directory-wide path pattern.
 * @returns {boolean} Whether the path matches the pattern.
 */
export function matchesPath(path, pattern) {
  if (
    typeof path !== "string" ||
    !path ||
    path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return false;
  const prefix = root(pattern);
  return path === prefix || (pattern.endsWith("/**") && path.startsWith(prefix + "/"));
}

/**
 * Builds the configured patterns used to identify test files.
 * @param {object} tdd Tester-first development configuration.
 * @returns {string[]} Test path patterns.
 */
function testPathPatterns(tdd) {
  return tdd.testPatterns ?? tdd.testPaths ?? [];
}

/**
 * Resolves the paths the tester may change for the issue.
 * @param {object} config Validated workflow configuration.
 * @returns {string[]} Effective tester write patterns.
 */
export function testerWritePatterns(config) {
  const patterns = testPathPatterns(config.tdd);
  const result = [];
  for (const scope of config.allowedWritePaths) {
    const prefix = root(scope);
    for (const pattern of patterns) {
      if (!scope.endsWith("/**")) {
        if (matchesGlob(scope, pattern)) result.push(scope);
        continue;
      }
      if (pattern.startsWith("**/")) result.push(`${prefix}/${pattern}`);
      else {
        const literal = pattern.split(/[?*[{]/)[0];
        if (literal.startsWith(prefix + "/")) result.push(pattern);
        else if (prefix.startsWith(literal) && pattern.includes("*"))
          throw new Error(
            `Ambiguous test pattern ${pattern} inside ${scope}; use a global **/ pattern`,
          );
      }
    }
  }
  return [...new Set(result)];
}

/**
 * Checks whether a changed path belongs to the test scope.
 * @param {string} path Repository-relative file path.
 * @param {object} config Validated workflow configuration.
 * @returns {boolean} Whether the path is covered by a configured test pattern.
 */
export function isTestPath(path, config) {
  return (
    !!path &&
    !path.startsWith("/") &&
    !path.split("/").some((part) => !part || part === "." || part === "..") &&
    testPathPatterns(config.tdd).some((pattern) => matchesGlob(path, pattern))
  );
}

/**
 * Validates the tester-first development configuration.
 * @param {object} config Workflow configuration.
 * @returns {object} Validated TDD configuration.
 * @throws {Error} If test and implementation scopes or role settings are invalid.
 */
export function validateTddConfig(config) {
  const tdd = config.tdd;
  if (!tdd || !Array.isArray(testPathPatterns(tdd)) || !Array.isArray(tdd.implementationPaths))
    throw new Error("Configure explicit tester and implementer write scopes");
  if (tdd.testPatterns) {
    if (
      tdd.testPatterns.some(
        (pattern) =>
          typeof pattern !== "string" ||
          !pattern ||
          pattern.startsWith("/") ||
          pattern.includes("..") ||
          pattern.includes("\\") ||
          !/^[\w./*?{}\[\],-]+$/.test(pattern),
      )
    )
      throw new Error("Invalid testPatterns glob");
    if (tdd.testPatterns.length && !testerWritePatterns(config).length)
      throw new Error("No test patterns intersect the write allowlist");
  }
  const exactTestPaths = tdd.testPatterns ? [] : testPathPatterns(tdd);
  for (const group of [exactTestPaths, tdd.implementationPaths])
    for (const pattern of group) {
      root(pattern);
      if (
        !config.allowedWritePaths.some(
          (scope) =>
            matchesPath(root(pattern), scope) &&
            (!pattern.endsWith("/**") || scope.endsWith("/**")),
        )
      )
        throw new Error("TDD scopes must stay inside the repository write allowlist");
      if (
        config.protectedPaths.some(
          (scope) =>
            matchesPath(root(pattern), scope.endsWith("/") ? scope + "**" : scope) ||
            matchesPath(scope.replace(/\/$/, ""), pattern),
        )
      )
        throw new Error("TDD scopes cannot include protected policy");
    }
  for (const test of exactTestPaths)
    for (const code of tdd.implementationPaths)
      if (matchesPath(root(test), code) || matchesPath(root(code), test))
        throw new Error("Tester and implementer write scopes must be disjoint");
  for (const role of TDD_ROLES) {
    const profile = tdd.profiles?.[role];
    if (!profile || Object.keys(profile).some((key) => !["model", "reasoning"].includes(key)))
      throw new Error("TDD role profiles accept only model and reasoning overrides");
    for (const value of Object.values(profile))
      if (value !== null && (typeof value !== "string" || !/^[\w./:-]+$/.test(value)))
        throw new Error("Invalid TDD model or reasoning override");
  }
  return tdd;
}

/**
 * Enforces the tester and implementer write boundaries.
 * @param {object} config Workflow configuration.
 * @returns {void}
 * @throws {Error} If required test or implementation scopes are missing.
 */
export function assertTddWriteScopes(config) {
  const tdd = validateTddConfig(config);
  if (!testPathPatterns(tdd).length || !tdd.implementationPaths.length)
    throw new Error(
      "Configure allowedWritePaths, tdd.testPatterns (or tdd.testPaths), and tdd.implementationPaths in workflow.config.json before starting scoped changes",
    );
}

/**
 * Rejects changed files outside the current role write scope.
 * @param {Array<{filename: string, previous_filename: string=}>} files Changed GitHub file records.
 * @param {"tester"|"implementer"} role Active TDD role.
 * @param {object} config Workflow configuration.
 * @returns {void}
 * @throws {Error} If a changed path is outside the role's allowed scope.
 */
export function assertRoleChanges(files, role, config) {
  const tdd = validateTddConfig(config);
  const scopes =
    role === ROLES.TESTER
      ? config.allowedWritePaths
      : role === ROLES.IMPLEMENTER
        ? tdd.implementationPaths
        : null;
  if (!scopes) throw new Error("Unknown TDD role");
  if (role === ROLES.TESTER && !testPathPatterns(tdd).length)
    throw new Error(
      "Configure tdd.testPatterns (or tdd.testPaths) in workflow.config.json before changing tests",
    );
  if (role === ROLES.IMPLEMENTER && !scopes.length)
    throw new Error(
      "Configure allowedWritePaths and tdd.implementationPaths in workflow.config.json before making implementation changes",
    );
  for (const file of files) {
    if (!file.filename) throw new Error("Missing changed filename");
    // Both sides of a rename must belong to the same role. Deleting or moving
    // another role's file is a write to that file too.
    for (const path of [file.filename, file.previous_filename].filter(Boolean))
      if (
        !scopes.some((scope) => matchesPath(path, scope)) ||
        config.protectedPaths.some((scope) =>
          matchesPath(path, scope.endsWith("/") ? scope + "**" : scope),
        ) ||
        (role === ROLES.TESTER ? !isTestPath(path, config) : isTestPath(path, config))
      )
        throw new Error(`${role} cannot change ${path}`);
  }
}

/**
 * Checks the paths an implementer authored. Edits to existing test files stay within the tester's
 * write scope and are decided by the accepted tests at the candidate, not by who made them.
 * @param {string[]} paths Repository-relative paths the implementer authored.
 * @param {object} config Workflow configuration.
 * @returns {string[]} The authored test paths.
 * @throws {Error} If a path is protected or outside both roles' write scopes.
 */
export function assertAuthoredChanges(paths, config) {
  const files = (selected) => selected.map((filename) => ({ filename }));
  const tests = paths.filter((path) => isTestPath(path, config));
  assertRoleChanges(
    files(paths.filter((path) => !tests.includes(path))),
    ROLES.IMPLEMENTER,
    config,
  );
  assertRoleChanges(files(tests), ROLES.TESTER, config);
  return tests;
}

/**
 * Records the next role and accepted commit for a TDD handoff.
 * @param {object} options Handoff identity and acceptance data.
 * @param {number} options.issue Issue number.
 * @param {string} options.branch Shared issue branch.
 * @param {string} options.head Accepted commit SHA.
 * @param {string} options.baseline Baseline commit SHA.
 * @param {string} options.acceptanceDigest Digest of accepted criteria.
 * @param {number} [options.cycle=1] TDD handoff cycle.
 * @returns {object} Initial tester-owned handoff record.
 */
export function createHandoff({ issue, branch, head, baseline, acceptanceDigest, cycle = 1 }) {
  if (
    !Number.isSafeInteger(issue) ||
    issue < 1 ||
    branch !== issueBranch(issue) ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !/^[a-f0-9]{64}$/.test(acceptanceDigest)
  )
    throw new Error(
      "A TDD handoff must bind the issue, shared branch, commit, and acceptance criteria",
    );
  if (!/^[a-f0-9]{40}$/.test(baseline || "") || !Number.isInteger(cycle) || cycle < 1 || cycle > 10)
    throw new Error("Invalid handoff baseline or cycle");
  return {
    version: 1,
    issue,
    branch,
    head,
    baseline,
    acceptanceDigest,
    cycle,
    owner: ROLES.TESTER,
    phase: TDD_STAGES.TESTS,
    evidence: [],
  };
}

/**
 * Validates recorded Red or Green verification evidence.
 * @param {object} report Test runner evidence.
 * @param {object} options Expected issue, digest, commits, phase, and accepted failures.
 * @returns {string} Digest of the validated report.
 * @throws {Error} If evidence is stale, incomplete, or does not meet the phase criteria.
 */
export function validateEvidence(
  report,
  { issue, acceptanceDigest, head, baseline, expectedFailures, phase },
) {
  if (
    report.issue !== issue ||
    report.acceptanceDigest !== acceptanceDigest ||
    report.head !== head ||
    report.baseline !== baseline ||
    report.phase !== phase ||
    report.baselinePassed !== true
  )
    throw new Error("TDD evidence is stale or the baseline/infrastructure failed");
  if (report.infrastructureErrors?.length)
    throw new Error(
      `${phase === TDD_STAGES.RED ? "Red" : "Green"} rejected for infrastructure errors (such as import or syntax errors), not assertion failures: ${report.infrastructureErrors.slice(0, MAX_REPORTED_INFRASTRUCTURE_ERRORS).join("; ")}`,
    );
  if (
    !Array.isArray(report.failed) ||
    !Array.isArray(report.passed) ||
    (!report.passed.length && !report.failed.length)
  )
    throw new Error("TDD runner must report executed test identities");
  const identities = [...report.passed, ...report.failed.map((test) => test?.id)];
  if (
    identities.some((id) => typeof id !== "string" || !id.trim()) ||
    new Set(identities).size !== identities.length
  )
    throw new Error(
      `${phase === TDD_STAGES.GREEN ? "Green" : "Red"} evidence contains invalid or duplicate test identities`,
    );
  if (phase === TDD_STAGES.RED) {
    if (!report.failed.length)
      throw new Error("Red rejected: no failing tests were observed; the tests must fail first");
    if (report.failed.some((test) => test.kind !== ASSERTION_FAILURE_KIND))
      throw new Error("Red rejected: every failure must be an assertion failure");
    if (expectedFailures !== undefined) {
      if (
        !Array.isArray(expectedFailures) ||
        !expectedFailures.length ||
        new Set(expectedFailures).size !== expectedFailures.length
      )
        throw new Error("An explicit expected list must name the failing acceptance tests");
      const failures = report.failed.map((test) => test.id).sort();
      if (JSON.stringify(failures) !== JSON.stringify([...expectedFailures].sort()))
        throw new Error("Red requires exactly the expected assertion failures");
    }
  } else if (phase !== TDD_STAGES.GREEN || report.failed.length)
    throw new Error(
      `Green requires all executed tests to pass; failed: ${report.failed.map((test) => test.id).join(", ")}`,
    );
  const missing =
    phase === TDD_STAGES.GREEN
      ? (expectedFailures || []).filter((id) => !report.passed.includes(id))
      : [];
  if (missing.length)
    throw new Error(
      `Green must execute and pass every accepted test; missing: ${missing.join(", ")}`,
    );
  return digest(JSON.stringify(report));
}

/**
 * Captures the latest accepted Red that a test-free correction cycle restores when Green closes it.
 * @param {object} state Handoff record that is leaving Review or the implementer's ownership.
 * @returns {object|undefined} Baseline, Red head, and focused test selection, when a Red exists.
 */
export function acceptedRedOf(state) {
  if (!state.redHead) return state.acceptedRed;
  return {
    baseline: state.baseline,
    redHead: state.redHead,
    ...(state.testFiles && { testFiles: state.testFiles }),
  };
}

/**
 * Transfers issue worktree ownership from tester to implementer.
 * @param {object} state Current handoff record.
 * @param {object} report Verified Red evidence.
 * @param {string[]} [expectedFailures] Optional explicit contract; the observed failures are recorded either way.
 * @returns {object} Implementer-owned handoff record.
 */
export function handoffToImplementer(state, report, expectedFailures) {
  if (state.owner !== ROLES.TESTER || state.phase !== TDD_STAGES.TESTS)
    throw new Error("Tester does not own this handoff");
  const evidence = validateEvidence(report, {
    issue: state.issue,
    acceptanceDigest: state.acceptanceDigest,
    head: state.head,
    baseline: state.baseline,
    expectedFailures,
    phase: TDD_STAGES.RED,
  });
  const next = {
    ...state,
    owner: ROLES.IMPLEMENTER,
    phase: TDD_STAGES.IMPLEMENTATION,
    expectedFailures: report.failed.map((test) => test.id).sort(),
    redHead: state.head,
    ...(report.testFiles && { testFiles: report.testFiles }),
    evidence: [...state.evidence, evidence],
  };
  delete next.acceptedRed;
  return next;
}

/**
 * Returns issue worktree ownership to the tester for a test correction.
 * @param {object} state Current handoff record.
 * @param {string} reason Explanation of the requested test correction.
 * @returns {object} Tester-owned next-cycle handoff record.
 */
export function returnToTester(state, reason) {
  if (state.owner !== ROLES.IMPLEMENTER || !reason?.trim())
    throw new Error("A test revision needs an implementer handback reason");
  if (state.cycle >= 10) throw new Error("TDD handoff limit exhausted; human resolution required");
  const next = {
    ...state,
    owner: ROLES.TESTER,
    phase: TDD_STAGES.TESTS,
    cycle: state.cycle + 1,
    reason,
    redHead: null,
    acceptedRed: acceptedRedOf(state),
  };
  delete next.testFiles;
  return next;
}

/**
 * Hands a tester-owned correction cycle that added no test IDs to the implementer under the
 * accepted Red, so the fix needs no new Red.
 * @param {object} state Tester-owned correction-cycle handoff record.
 * @param {string} reason Explanation of the production fix the implementer should make.
 * @returns {object} Implementer-owned handoff record bound to the accepted Red.
 */
export function handOffCorrection(state, reason) {
  if (state.owner !== ROLES.TESTER || state.phase !== TDD_STAGES.TESTS || !reason?.trim())
    throw new Error("A tester correction handoff needs a tester-owned cycle and a reason");
  const { acceptedRed, ...rest } = state;
  if (!acceptedRed || !state.expectedFailures?.length)
    throw new Error("A correction cycle without an accepted earlier Red needs a Red");
  return {
    ...rest,
    ...acceptedRed,
    owner: ROLES.IMPLEMENTER,
    phase: TDD_STAGES.IMPLEMENTATION,
    reason,
  };
}

/**
 * Records a completed implementation and its accepted head.
 * @param {object} state Current implementer-owned handoff record.
 * @param {object} report Verified Green evidence.
 * @returns {object} Review-ready handoff record.
 */
export function completeImplementation(state, report) {
  if (state.owner !== ROLES.IMPLEMENTER || state.phase !== TDD_STAGES.IMPLEMENTATION)
    throw new Error("Implementer does not own this handoff");
  const evidence = validateEvidence(report, {
    issue: state.issue,
    acceptanceDigest: state.acceptanceDigest,
    head: state.head,
    baseline: state.redHead,
    phase: TDD_STAGES.GREEN,
    expectedFailures: state.expectedFailures,
  });
  return {
    ...state,
    owner: null,
    phase: TDD_STAGES.REVIEW,
    evidence: [...state.evidence, evidence],
  };
}

/**
 * Closes a tester-owned correction cycle that changed no tests since the last Green.
 * @param {object} state Tester-owned handoff record.
 * @param {object} report Verified Green evidence on the exact head against the accepted Red head.
 * @returns {object} Review-ready handoff record that carries the accepted Red forward.
 */
export function completeTestFreeCorrection(state, report) {
  if (
    state.owner !== ROLES.TESTER ||
    state.phase !== TDD_STAGES.TESTS ||
    state.cycle < MIN_CORRECTION_CYCLE
  )
    throw new Error("Only a correction cycle can close with Green alone; verify a Red first");
  const { acceptedRed, ...rest } = state;
  if (!acceptedRed || !state.expectedFailures?.length)
    throw new Error("A correction cycle without an accepted earlier Red needs a Red");
  const evidence = validateEvidence(report, {
    issue: state.issue,
    acceptanceDigest: state.acceptanceDigest,
    head: state.head,
    baseline: acceptedRed.redHead,
    expectedFailures: state.expectedFailures,
    phase: TDD_STAGES.GREEN,
  });
  return {
    ...rest,
    ...acceptedRed,
    owner: null,
    phase: TDD_STAGES.REVIEW,
    evidence: [...state.evidence, evidence],
  };
}

/**
 * Validates the documented reason for skipping Red and Green.
 * @param {object} value TDD applicability and exemption reason.
 * @returns {object} Validated TDD assessment.
 * @throws {Error} If a required reason is absent.
 */
export function validateTddExemption(value) {
  if (!value || typeof value.required !== "boolean" || (!value.required && !value.reason?.trim()))
    throw new Error("A TDD exemption requires an explicit reason");
  return value;
}
