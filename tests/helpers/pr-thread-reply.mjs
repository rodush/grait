import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { issueDigest } from "../../scripts/lib/policy.mjs";
import { createSetupServiceFixture } from "./setup-fixture.mjs";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const pem = privateKey.export({ type: "pkcs8", format: "pem" });

const botIds = { writer: 10001, reviewer: 20001 };

const apps = Object.fromEntries(
  Object.entries(botIds).map(([role, botUserId]) => [
    role,
    {
      name: `grait-${role}`,
      slug: `grait-${role}`,
      id: role === "writer" ? 100 : 200,
      botUserId,
      clientId: `Iv1.${role}`,
      pem,
      phase: "installed",
      installed: true,
    },
  ]),
);

const variables = Object.entries({
  AUTOMATION_ENABLED: "true",
  PROJECT_ID: "project-node",
  PROJECT_NUMBER: "12",
  PROJECT_OWNER: "acme",
  AUTOMATION_LOGIN: "grait-writer[bot]",
  REVIEW_LOGIN: "grait-reviewer[bot]",
  AUTOMATION_APP_ID: "100",
  AUTOMATION_BOT_USER_ID: "10001",
  REVIEW_APP_ID: "200",
  REVIEW_BOT_USER_ID: "20001",
}).map(([name, value]) => ({ name, value }));

export const commands = [
  { namespace: "github", entry: "github.mjs", role: "writer" },
  { namespace: "orchestrator", entry: "orchestrator.mjs", role: "reviewer" },
];

const writerBot = { login: "grait-writer[bot]", id: botIds.writer, type: "Bot" };

export const head = "c".repeat(40);

const replyBody = "Fixed in the follow-up commit.\n\nValidation: focused checks passed.\n";

export const replyId = 9001;

export const replyUrl = "https://github.com/acme/service/pull/99#discussion_r9001";

// Messages produced when the command or its options do not exist at all.
export const unimplemented = /Unknown option|Unknown orchestrator operation|Choose push or pr/;

export const issue = {
  number: 1,
  node_id: "issue-1",
  title: "Deliver validated outcome",
  body: "Accepted behavior",
  state: "open",
  user: { login: "operator", id: 42, type: "User" },
  labels: [],
};

const digest = issueDigest(issue);

export const claimed = {
  version: 1,
  number: 1,
  triagedDigest: digest,
  triage: { ready: true, blockers: [], tdd: { required: true } },
  claim: { issue: 1, branch: "agent/issue-1", digest },
};

export const ledgerComment = (id, state) => ({
  id,
  user: writerBot,
  body: `<!-- workflow-state:v1 -->\n\n\`\`\`json\n${JSON.stringify(state)}\n\`\`\``,
});

export const pull = {
  number: 99,
  state: "open",
  draft: false,
  body: "Deliver the accepted behavior.\n\nCloses #1",
  user: writerBot,
  labels: [],
  head: { ref: "agent/issue-1", sha: head, repo: { full_name: "acme/service" } },
  base: { ref: "main", sha: "d".repeat(40), repo: { full_name: "acme/service" } },
};

export const reviewComment = (id, prNumber = 99, extra = {}) => ({
  id,
  pull_request_url: `https://api.github.com/repos/acme/service/pulls/${prNumber}`,
  body: "Finding",
  user: { login: "operator", id: 42, type: "User" },
  ...extra,
});

export const createProjectItems = (status) => [
  {
    id: "project-issue-1",
    isArchived: false,
    fieldValueByName: { name: status },
    content: { __typename: "Issue", number: 1, repository: { nameWithOwner: "acme/service" } },
  },
];

function createThreadReplyScenario() {
  return {
    calls: [],
    replies: [],
    replyAuthor: null,
    issue,
    issueComments: [ledgerComment(701, claimed)],
    pull,
    pullLedger: [],
    reviewComments: [
      reviewComment(501),
      reviewComment(502, 99, { in_reply_to_id: 501 }),
      reviewComment(601, 98),
    ],
    projectItems: createProjectItems("In Progress"),
  };
}

const stub = `import { readFileSync, writeFileSync } from 'node:fs';
const request = globalThis.fetch;
const base = 'repos/acme/service/';
globalThis.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname.slice(1);
  const method = options.method || 'GET';
  const local = path.startsWith(base) ? path.slice(base.length) : null;
  const state = JSON.parse(readFileSync(process.env.GRAIT_SETUP_FIXTURE_STATE, 'utf8'));
  const body = options.body ? JSON.parse(options.body) : undefined;
  const bearer = options.headers?.Authorization || '';
  const identity = ['writer', 'reviewer'].find(role => bearer.includes('synthetic-' + role + '-installation')) || 'human';
  let response;
  let status = 200;
  let match;
  if (method === 'GET' && local === 'pulls/99') response = state.pull;
  else if (method === 'GET' && local === 'issues/99') response = { ...state.pull, pull_request: {} };
  else if (method === 'GET' && local === 'issues/99/comments') response = state.pullLedger;
  else if (method === 'GET' && local === 'pulls/99/comments')
    response = state.reviewComments.filter(c => c.pull_request_url.endsWith('/pulls/99'));
  else if (method === 'GET' && (match = local?.match(/^pulls\\/comments\\/(\\d+)$/))) {
    response = state.reviewComments.find(c => c.id === Number(match[1]));
    if (!response) { status = 404; response = { message: 'Not Found' }; }
  } else if (method === 'POST' && local && /^pulls\\/99\\/comments(\\/\\d+\\/replies)?$/.test(local)) {
    const direct = local.match(/comments\\/(\\d+)\\/replies/);
    const target = direct ? Number(direct[1]) : body.in_reply_to;
    state.replies.push({ target, body: body.body, identity });
    status = 201;
    response = {
      id: ${replyId},
      html_url: ${JSON.stringify(replyUrl)},
      in_reply_to_id: target,
      body: body.body,
      user: state.replyAuthor || { id: identity === 'reviewer' ? 20001 : 10001, login: 'grait-' + identity + '[bot]', type: 'Bot' },
    };
  } else return request(url, options);
  state.calls.push({ path, method, body, identity });
  writeFileSync(process.env.GRAIT_SETUP_FIXTURE_STATE, JSON.stringify(state));
  return Response.json(response, { status });
};`;

export async function createThreadReplyFixture(t) {
  const f = await createSetupServiceFixture({
    configured: true,
    localEnabled: true,
    localApps: apps,
    variables,
  });
  t.after(() => f.close());
  const injection = join(f.directory, ".git/thread-reply.mjs");
  await writeFile(injection, stub);
  const bodyPath = join(f.directory, ".git/reply.md");
  await writeFile(bodyPath, replyBody);
  const blankPath = join(f.directory, ".git/blank.md");
  await writeFile(blankPath, " \n\t\n");
  const reply = async (
    { entry },
    { pr = "99", comment = "501", body = bodyPath, changes = {} } = {},
  ) => {
    await f.update({ ...createThreadReplyScenario(), ...changes });
    const args = ["reply", `--pr=${pr}`, `--comment=${comment}`];
    if (body !== null) args.push(`--body-file=${body}`);
    const result = await f.run(entry, args, {
      env: {
        NODE_OPTIONS: `--import=${join(f.directory, "preload.mjs")} --import=${injection}`,
      },
    });
    return { ...result, state: await f.state() };
  };
  return { ...f, reply, blankPath };
}

export function assertOnlyReplyWrites(state, expectedReplies) {
  const writes = state.calls.filter(
    ({ path, method, body }) =>
      method !== "GET" &&
      !path.startsWith("app/installations/") &&
      !(path === "graphql" && !/\bmutation\b/.test(body?.query || "")),
  );
  assert.equal(writes.length, expectedReplies, "only the thread reply may be written");
  for (const { path, method } of writes) {
    assert.equal(method, "POST");
    assert.match(path, /^repos\/acme\/service\/pulls\/99\/comments(\/\d+\/replies)?$/);
  }
  assert.doesNotMatch(JSON.stringify(state.calls), /resolveReviewThread|unresolveReviewThread/i);
}

export async function assertRefused(f, options, message) {
  for (const command of commands) {
    const result = await f.reply(command, options);
    const label = `${command.namespace} reply`;
    assert.notEqual(result.status, 0, `${label} must be refused`);
    assert.doesNotMatch(result.output, unimplemented, `${label} must exist`);
    assert.match(result.output, message, `${label} must explain the refusal`);
    assert.equal(result.state.replies.length, 0, `${label} must not post`);
    assertOnlyReplyWrites(result.state, 0);
  }
}

export function assertPosted(result, { role }, target = 501) {
  assert.equal(result.status, 0, "reply command succeeds");
  assert.deepEqual(result.state.replies, [{ target, body: replyBody, identity: role }]);
  assertOnlyReplyWrites(result.state, 1);
}

export const [writer, reviewer] = commands;

export const readSourceFile = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
