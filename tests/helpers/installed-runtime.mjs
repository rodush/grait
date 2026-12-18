import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createSetupServiceFixture } from "./setup-fixture.mjs";
import { issueDigest } from "../../scripts/lib/policy.mjs";

const sourceRoot =
  process.env.GRAIT_TEST_SOURCE_ROOT || fileURLToPath(new URL("../..", import.meta.url));

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const apps = Object.fromEntries(
  ["writer", "reviewer"].map((role) => [
    role,
    {
      name: `grait-${role}`,
      slug: `grait-${role}`,
      id: role === "writer" ? 100 : 200,
      botUserId: role === "writer" ? 10001 : 20001,
      clientId: `Iv1.${role}`,
      pem: privateKey.export({ type: "pkcs8", format: "pem" }),
      installed: true,
    },
  ]),
);

export const variables = [
  { name: "AUTOMATION_ENABLED", value: "true" },
  { name: "PROJECT_ID", value: "project-node" },
  { name: "AUTOMATION_LOGIN", value: "grait-writer[bot]" },
  { name: "REVIEW_LOGIN", value: "grait-reviewer[bot]" },
  { name: "AUTOMATION_APP_ID", value: "100" },
  { name: "AUTOMATION_BOT_USER_ID", value: "10001" },
  { name: "REVIEW_APP_ID", value: "200" },
  { name: "REVIEW_BOT_USER_ID", value: "20001" },
];

export const issue = {
  number: 1,
  node_id: "issue-1",
  title: "Deliver installed workflow",
  body: "Accepted public behavior",
  state: "open",
  user: { login: "operator", id: 42, type: "User" },
  labels: [],
};

export const stateComment = (state, number = 1) => ({
  id: number === 1 ? 701 : 799,
  user: { login: "grait-writer[bot]", id: 10001, type: "Bot" },
  body: `<!-- workflow-state:v1 -->\n\n\`\`\`json\n${JSON.stringify(state)}\n\`\`\``,
});

export async function createInstalledPackageDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-runtime-package-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(join(sourceRoot, "dist"), join(directory, "dist"), { recursive: true });
  await cp(join(sourceRoot, "package.json"), join(directory, "package.json"));
  return { directory, cli: join(directory, "dist/cli.mjs") };
}

export async function createInstalledRuntimeFixture(
  t,
  { active = true, claimed = true, headState = "current" } = {},
) {
  const installed = await createInstalledPackageDirectory(t);
  const f = await createSetupServiceFixture({
    configured: true,
    localEnabled: active,
    localApps: apps,
    variables,
  });
  t.after(() => f.close());
  // The adopting application contains no GRAIT implementation or npm tooling.
  for (const path of [
    "scripts",
    "automation",
    "config",
    "node_modules",
    "package.json",
    "package-lock.json",
    ".npmrc",
    ".agents",
    ".claude",
    ".codex",
    ".github/agents",
    ".github/skills",
  ])
    await rm(join(f.directory, path), { recursive: true, force: true });
  await mkdir(join(f.directory, "app/nested"), { recursive: true });
  await writeFile(join(f.directory, "app/build.gradle.kts"), "// Existing Kotlin application\n");
  f.git(["add", "--all"]);
  f.git(["commit", "--quiet", "-m", "test: retain only adopting application artifacts"]);
  f.git(["switch", "-c", "agent/issue-1"]);
  const head = f.git(["rev-parse", "HEAD"]);
  const digest = issueDigest(issue);
  const record = {
    version: 1,
    number: 1,
    triagedDigest: digest,
    triage: { ready: true, blockers: [], tdd: { required: true } },
    ...(claimed
      ? {
          claim: { issue: 1, branch: "agent/issue-1", digest },
          tdd: { phase: "review", head: headState === "stale" ? "b".repeat(40) : head },
        }
      : {}),
  };
  await f.update({
    issue,
    remoteHead: head,
    issueComments: [stateComment(record)],
    prComments: [],
    projectItems: [
      {
        id: "project-issue-1",
        isArchived: false,
        fieldValueByName: { name: claimed ? "In Progress" : "Ready" },
        content: {
          __typename: "Issue",
          number: 1,
          title: issue.title,
          repository: { nameWithOwner: "acme/service" },
        },
      },
    ],
  });
  const injection = join(f.directory, ".git/runtime-service.mjs");
  await writeFile(injection, serviceExtension);
  const cliEntry = relative(join(f.directory, "scripts"), installed.cli);
  const run = (args) =>
    f.run(cliEntry, ["--cwd", join(f.directory, "app/nested"), ...args], {
      env: {
        NODE_OPTIONS: `--import=${join(f.directory, "preload.mjs")} --import=${injection}`,
      },
    });
  return { ...f, installed, head, record, run };
}

const serviceExtension = `
import { readFileSync, writeFileSync } from "node:fs";
const original = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const parsed = new URL(url);
  if (parsed.hostname !== "api.github.com") throw new Error("Live network disabled");
  const path = parsed.pathname.slice(1), method = options.method || "GET";
  const state = JSON.parse(readFileSync(process.env.GRAIT_SETUP_FIXTURE_STATE, "utf8"));
  const identity = options.headers?.Authorization?.includes("synthetic-reviewer-installation") ? "reviewer" : options.headers?.Authorization?.includes("synthetic-writer-installation") ? "writer" : "human";
  const body = options.body ? JSON.parse(options.body) : undefined;
  let value;
  if (method === "GET" && path === "repos/acme/service/git/ref/heads/agent/issue-1") value = { object: { sha: state.remoteHead } };
  else if (method === "PATCH" && /^repos\\/acme\\/service\\/issues\\/comments\\/(701|799)$/.test(path)) {
    const comments = path.endsWith("701") ? state.issueComments : state.prComments;
    value = comments.find(comment => comment.id === Number(path.split("/").at(-1)));
    Object.assign(value, body);
  } else if (method === "GET" && path === "repos/acme/service/issues/99/comments") value = state.prComments;
  else if (method === "POST" && path === "repos/acme/service/issues/99/comments") {
    value = { id: 799, user: { login: "grait-writer[bot]", id: 10001, type: "Bot" }, ...body }; state.prComments.push(value);
  } else if (method === "GET" && path === "repos/acme/service/pulls/99") value = { number: 99, state: "open", draft: false, changed_files: 1, body: "Closes #1", user: state.pullActor || { login: "grait-writer[bot]", id: 10001, type: "Bot" }, labels: [], head: { sha: state.remoteHead } };
  else if (method === "GET" && path === "repos/acme/service/pulls/99/files") value = [{ filename: "src/outcome.txt", status: "added", patch: "@@ -0,0 +1 @@\\n+Outcome" }];
  else if (method === "POST" && path === "repos/acme/service/pulls/99/reviews") {
    value = { id: 801, user: state.publishedReviewer || { login: identity === "reviewer" ? "grait-reviewer[bot]" : "wrong-identity", id: identity === "reviewer" ? 20001 : 99999, type: "Bot" }, commit_id: body.commit_id, state: { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[body.event], body: body.body };
    state.publishedReviews = [...(state.publishedReviews || []), value];
  } else if (method === "POST" && path.startsWith("repos/acme/service/statuses/")) value = {};
  else return original(url, options);
  state.calls.push({ path, method, body, identity, query: parsed.search });
  writeFileSync(process.env.GRAIT_SETUP_FIXTURE_STATE, JSON.stringify(state));
  return Response.json(value);
};
`;

export async function reviewCurrentHead(f, round) {
  const report = join(f.directory, ".git/review.json");
  await writeFile(
    report,
    JSON.stringify({
      version: 1,
      pr: 99,
      head: f.head,
      round,
      verdict: "APPROVE",
      blockers: [],
      rethink: false,
      conflicts: false,
      body: "Verified accepted behavior.",
      comments: [],
    }),
  );
  return f.run(["orchestrator", "review", "--pr", "99", "--file", report]);
}
