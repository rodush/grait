import test from "node:test";
import * as tdd from "../../scripts/lib/tdd.mjs";

export const head = "a".repeat(40);

export const baseline = "b".repeat(40);

export const acceptanceDigest = "c".repeat(64);

export function createTddConfig() {
  return {
    allowedWritePaths: ["tests/**", "src/**", "assets/**"],
    protectedPaths: [".github/", "src/security-policy.json"],
    tdd: {
      testPatterns: ["tests/**", "**/test_*.py", "**/*.spec.py"],
      implementationPaths: ["src/application/**", "assets/**"],
      profiles: {
        tester: { model: "test-model", reasoning: "high" },
        implementer: { model: "code-model", reasoning: "medium" },
      },
    },
  };
}

export function createHandoffInput(overrides = {}) {
  return tdd.createHandoff({
    issue: 12,
    branch: "agent/issue-12",
    head,
    baseline,
    acceptanceDigest,
    ...overrides,
  });
}

export function createTddEvidence(overrides = {}) {
  return {
    issue: 12,
    acceptanceDigest,
    head,
    baseline,
    phase: "red",
    baselinePassed: true,
    infrastructureErrors: [],
    passed: ["existing behavior"],
    failed: [{ id: "acceptance behavior", kind: "assertion" }],
    ...overrides,
  };
}
