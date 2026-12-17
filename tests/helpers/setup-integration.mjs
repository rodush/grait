import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setupFixture } from "./setup-fixture.mjs";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const pem = privateKey.export({ type: "pkcs8", format: "pem" });

export const installedApps = Object.fromEntries(
  ["writer", "reviewer"].map((role) => [
    role,
    {
      name: `grait-${role}`,
      slug: `grait-${role}`,
      id: role === "writer" ? 100 : 200,
      botUserId: role === "writer" ? 10001 : 20001,
      clientId: `Iv1.${role}`,
      pem,
      phase: "installed",
      installed: true,
    },
  ]),
);

export const variables = [
  { name: "AUTOMATION_ENABLED", value: "false" },
  { name: "PROJECT_ID", value: "project-node" },
  { name: "PROJECT_NUMBER", value: "12" },
  { name: "PROJECT_OWNER", value: "acme" },
  { name: "AUTOMATION_LOGIN", value: "grait-writer[bot]" },
  { name: "REVIEW_LOGIN", value: "grait-reviewer[bot]" },
  { name: "AUTOMATION_APP_ID", value: "100" },
  { name: "AUTOMATION_BOT_USER_ID", value: "10001" },
  { name: "REVIEW_APP_ID", value: "200" },
  { name: "REVIEW_BOT_USER_ID", value: "20001" },
];

export const rules = [
  "Required delivery gates",
  "Human merge authority",
  "Release tag protections",
].map((name, index) => ({
  id: index + 1,
  name,
  source: "acme/service",
  enforcement: name.toLowerCase().includes("release") ? "active" : "disabled",
}));

export async function fixture(t, overrides = {}) {
  const f = await setupFixture({
    configured: true,
    localApps: installedApps,
    variables,
    rules,
    ...overrides,
  });
  t.after(() => f.close());
  return f;
}

export function noCloudProvisioning(state) {
  assert.equal(state.createdProjects, 0);
  assert.ok(
    !state.calls.some(
      ({ path, method }) =>
        path.includes("app-manifests") ||
        path.includes("/actions/secrets") ||
        path.includes("/environments/") ||
        (/\/issues$/.test(path) && method === "POST"),
    ),
  );
  assert.ok(
    !state.commands.some(({ args }) => ["browse", "secret", "aw", "extension"].includes(args[0])),
  );
}

export function assertWriterStatusBinding(state) {
  const gates = state.calls.find(({ body }) => body?.name === "Required delivery gates")?.body;
  const checks = gates?.rules.find(({ type }) => type === "required_status_checks");
  assert.equal(
    checks?.parameters.required_status_checks.find(({ context }) => context === "Agent review")
      ?.integration_id,
    installedApps.writer.id,
  );
}

export async function selectCopilot(f, { implementationProfile = false } = {}) {
  const configured = structuredClone(f.config);
  configured.engine = "copilot";
  configured.supportedEngines = ["codex", "claude", "copilot"];
  if (implementationProfile)
    configured.tdd.profiles.implementer = { model: "gpt-5", reasoning: "high" };
  await writeFile(join(f.directory, "workflow.config.json"), JSON.stringify(configured));
  f.git(["add", "workflow.config.json"]);
  f.git(["commit", "-m", "test: select native Copilot harness"]);
}

export const nativeValue = (args, flag) => args[args.indexOf(flag) + 1];

export const publishingIdVariables = variables.filter(
  ({ name }) => name.endsWith("_ID") && name !== "PROJECT_ID",
);

export function assertPublishingIds(state) {
  const remote = new Map(state.variables.map(({ name, value }) => [name, value]));
  for (const { name, value } of publishingIdVariables) assert.equal(remote.get(name), value, name);
}

export function assertCleanSetupGuidance(output) {
  assert.match(output, /setup/i);
  assert.doesNotMatch(output, /migrat/i);
}
