import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSetupServiceFixture } from "./setup-fixture.mjs";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const pem = privateKey.export({ type: "pkcs8", format: "pem" });

const installedApps = Object.fromEntries(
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

export async function createRulesetFallbackFixture(t, overrides = {}) {
  const f = await createSetupServiceFixture({
    configured: true,
    localApps: installedApps,
    variables,
    rules,
    remoteOwners: "* @operator\n",
    failurePath: "repos/acme/service/rulesets",
    failureStatus: 403,
    ...overrides,
  });
  t.after(() => f.close());
  const injection = join(f.directory, ".git/ruleset-failure.mjs");
  await writeFile(
    injection,
    `import { readFileSync, writeFileSync } from 'node:fs';
const request = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const state = JSON.parse(readFileSync(process.env.GRAIT_SETUP_FIXTURE_STATE, 'utf8'));
  const path = new URL(url).pathname.slice(1);
  const method = options.method || 'GET';
  if (state.failureStatus && path === state.failurePath && (!state.failureMethod || method === state.failureMethod)) {
    state.calls.push({ path, method, body: options.body ? JSON.parse(options.body) : undefined, identity: 'human' });
    writeFileSync(process.env.GRAIT_SETUP_FIXTURE_STATE, JSON.stringify(state));
    return Response.json({ message: 'synthetic-sensitive-error-details' }, { status: state.failureStatus });
  }
  return request(url, options);
};`,
  );
  return {
    ...f,
    run: (entry, args = []) =>
      f.run(entry, args, {
        env: {
          NODE_OPTIONS: `--import=${join(f.directory, "preload.mjs")} --import=${injection}`,
        },
      }),
  };
}

export function assertGuidance(output) {
  assert.match(output, /https:\/\/github.com\/acme\/service\/settings\/rules/);
  assert.match(output, /private/i);
  assert.match(output, /GitHub Free|free plan/i);
  assert.match(output, /--acknowledge-unenforced-rules/);
  assert.match(output, /human/i);
  assert.match(output, /approv|merge/i);
  for (const name of ["Required delivery gates", "Release tag protections"])
    assert.ok(output.includes(`"name": "${name}"`));
  for (const expected of [
    '"required_approving_review_count": 1',
    '"require_code_owner_review": true',
    '"require_last_push_approval": true',
    '"required_review_thread_resolution": true',
    '"strict_required_status_checks_policy": true',
    '"context": "Template validation"',
    '"context": "Agent review"',
    '"integration_id": 7',
    '"integration_id": 100',
    '"~DEFAULT_BRANCH"',
    '"refs/tags/v*"',
  ])
    assert.ok(output.includes(expected), `Show the canonical configuration setting ${expected}`);
  assert.doesNotMatch(
    output,
    /synthetic-sensitive-error-details|synthetic-setup-token|BEGIN PRIVATE KEY/,
  );
}

export function assertNoProvisioningDuplicates(state) {
  assert.equal(state.createdProjects, 0);
  assert.ok(!state.calls.some(({ path }) => path.includes("app-manifests")));
}
