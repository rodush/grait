import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSetupServiceFixture } from "./setup-fixture.mjs";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const pem = privateKey.export({ type: "pkcs8", format: "pem" });

const apps = Object.fromEntries(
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

const variables = [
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
].map((name, index) => ({ id: index + 1, name, source: "acme/service", enforcement: "disabled" }));

export const args = ["--repo", "acme/service", "--yes", "--no-browser"];

export async function createSetupConfigInputFixture(t, changes = {}) {
  const f = await createSetupServiceFixture({
    configured: true,
    localApps: apps,
    variables,
    rules,
    ...changes,
  });
  t.after(() => f.close());
  return f;
}

export async function editConfig(f, staging = "unstaged") {
  const config = JSON.parse(await f.read("workflow.config.json"));
  config.maxConcurrentWorkers = 1;
  config.applicationMarker = "user-entered-input";
  config.projectSpecific = { preserve: ["custom", "configuration"] };
  await writeFile(join(f.directory, "workflow.config.json"), JSON.stringify(config));
  if (staging !== "unstaged") f.git(["add", "workflow.config.json"]);
  if (staging === "mixed") {
    config.projectSpecific.pendingEdit = "latest unstaged value";
    await writeFile(join(f.directory, "workflow.config.json"), JSON.stringify(config));
  }
  return config;
}

export function assertNoSetupMutation(state) {
  assert.ok(
    !state.calls.some(({ path, method, body }) =>
      path === "graphql" ? /^\s*mutation\b/.test(body.query) : method !== "GET",
    ),
  );
  assert.equal(state.createdProjects, 0);
  assert.ok(
    !state.commands.some(
      ({ command, args }) =>
        command === "npm" ||
        ["codex", "claude", "copilot"].includes(command) ||
        (command === "git" &&
          args.some((arg) => ["commit", "push", "add", "switch"].includes(arg))),
    ),
  );
}
