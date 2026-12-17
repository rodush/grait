import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { issueDigest } from "../scripts/lib/policy.mjs";
import { READ_ONLY_COMMANDS, STATE_CHANGING_COMMANDS } from "../scripts/lib/freshness.mjs";
import { setupFixture } from "./helpers/setup-fixture.mjs";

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

const commands = [
  { namespace: "github", entry: "github.mjs", role: "writer" },
  { namespace: "orchestrator", entry: "orchestrator.mjs", role: "reviewer" },
];
const writerBot = { login: "grait-writer[bot]", id: botIds.writer, type: "Bot" };
const head = "c".repeat(40);
const replyBody = "Fixed in the follow-up commit.\n\nValidation: focused checks passed.\n";
const replyId = 9001;
const replyUrl = "https://github.com/acme/service/pull/99#discussion_r9001";
// Messages produced when the command or its options do not exist at all.
const unimplemented = /Unknown option|Unknown orchestrator operation|Choose push or pr/;

const issue = {
  number: 1,
  node_id: "issue-1",
  title: "Deliver validated outcome",
  body: "Accepted behavior",
  state: "open",
  user: { login: "operator", id: 42, type: "User" },
  labels: [],
};
const digest = issueDigest(issue);
const claimed = {
  version: 1,
  number: 1,
  triagedDigest: digest,
  triage: { ready: true, blockers: [], tdd: { required: true } },
  claim: { issue: 1, branch: "agent/issue-1", digest },
};
const ledgerComment = (id, state) => ({
  id,
  user: writerBot,
  body: `<!-- workflow-state:v1 -->\n\n\`\`\`json\n${JSON.stringify(state)}\n\`\`\``,
});
const pull = {
  number: 99,
  state: "open",
  draft: false,
  body: "Deliver the accepted behavior.\n\nCloses #1",
  user: writerBot,
  labels: [],
  head: { ref: "agent/issue-1", sha: head, repo: { full_name: "acme/service" } },
  base: { ref: "main", sha: "d".repeat(40), repo: { full_name: "acme/service" } },
};
const reviewComment = (id, prNumber = 99, extra = {}) => ({
  id,
  pull_request_url: `https://api.github.com/repos/acme/service/pulls/${prNumber}`,
  body: "Finding",
  user: { login: "operator", id: 42, type: "User" },
  ...extra,
});
const projectItems = (status) => [
  {
    id: "project-issue-1",
    isArchived: false,
    fieldValueByName: { name: status },
    content: { __typename: "Issue", number: 1, repository: { nameWithOwner: "acme/service" } },
  },
];

function scenario() {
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
    projectItems: projectItems("In Progress"),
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

async function fixture(t) {
  const f = await setupFixture({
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
    await f.update({ ...scenario(), ...changes });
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

function assertOnlyReplyWrites(state, expectedReplies) {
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

async function assertRefused(f, options, message) {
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

function assertPosted(result, { role }, target = 501) {
  assert.equal(result.status, 0, "reply command succeeds");
  assert.deepEqual(result.state.replies, [{ target, body: replyBody, identity: role }]);
  assertOnlyReplyWrites(result.state, 1);
}

const [writer, reviewer] = commands;

test("github reply posts in the thread as the writer App and reports the recorded reply", async (t) => {
  const f = await fixture(t);
  const result = await f.reply(writer);
  assertPosted(result, writer);
  assert.match(result.output, new RegExp(`\\b${replyId}\\b`));
  assert.ok(result.output.includes(replyUrl));
  assert.ok(result.output.includes("grait-writer[bot]"));
});

test("orchestrator reply posts in the thread as the reviewer App and reports the recorded reply", async (t) => {
  const f = await fixture(t);
  const result = await f.reply(reviewer);
  assertPosted(result, reviewer);
  assert.match(result.output, new RegExp(`\\b${replyId}\\b`));
  assert.ok(result.output.includes(replyUrl));
  assert.ok(result.output.includes("grait-reviewer[bot]"));
});

test("a reply ID is normalized to the root comment of its thread", async (t) => {
  const f = await fixture(t);
  for (const command of commands) assertPosted(await f.reply(command, { comment: "502" }), command);
});

test("replies are allowed for claimed work in Review without Green evidence, a clean tree or the issue branch", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, "src/uncommitted.txt"), "local work");
  assert.notEqual(f.git(["branch", "--show-current"]), "agent/issue-1");
  for (const command of commands)
    assertPosted(
      await f.reply(command, { changes: { projectItems: projectItems("In Review") } }),
      command,
    );
});

test("a reviewer reply is independent of the review assignment and records no review round", async (t) => {
  const f = await fixture(t);
  const pullLedger = [
    ledgerComment(799, {
      version: 1,
      number: 99,
      reviewAssignment: { id: "other-assignment", head, round: 1 },
    }),
  ];
  assertPosted(await f.reply(reviewer, { changes: { pullLedger } }), reviewer);
});

test("replies fail when GitHub records an author other than the expected App bot user", async (t) => {
  const f = await fixture(t);
  for (const command of commands) {
    const result = await f.reply(command, {
      changes: { replyAuthor: { id: 42, login: "operator", type: "User" } },
    });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.output, unimplemented);
    assert.match(result.output, /author|publish|posted|identity/i);
    assert.equal(result.state.replies.length, 1);
    assertOnlyReplyWrites(result.state, 1);
  }
});

test("replies refuse a non-positive or malformed PR number", async (t) => {
  const f = await fixture(t);
  for (const pr of ["0", "-3", "abc", "99x"]) await assertRefused(f, { pr }, /--pr|PR number/i);
});

test("replies refuse a non-positive or malformed comment ID", async (t) => {
  const f = await fixture(t);
  for (const comment of ["0", "-5", "abc", "501/../1"])
    await assertRefused(f, { comment }, /--comment|comment ID/i);
});

test("replies refuse a missing body file option", async (t) => {
  const f = await fixture(t);
  await assertRefused(f, { body: null }, /body/i);
});

test("replies refuse an unreadable body file", async (t) => {
  const f = await fixture(t);
  await assertRefused(f, { body: join(f.directory, ".git/absent.md") }, /body|absent\.md/i);
});

test("replies refuse a blank body file", async (t) => {
  const f = await fixture(t);
  await assertRefused(f, { body: f.blankPath }, /blank|empty/i);
});

test("replies refuse a comment that does not exist", async (t) => {
  const f = await fixture(t);
  await assertRefused(
    f,
    { comment: "555" },
    /comment.*(not found|does not exist|not exist)|(not find|no such|no).*comment/i,
  );
});

test("replies refuse a comment that belongs to another PR", async (t) => {
  const f = await fixture(t);
  await assertRefused(
    f,
    { comment: "601" },
    /belong|another|different|not (on|in|part of)|does not exist|not found/i,
  );
});

test("replies refuse a thread whose root comment belongs to another PR", async (t) => {
  const f = await fixture(t);
  await assertRefused(
    f,
    {
      comment: "503",
      changes: {
        reviewComments: [reviewComment(503, 99, { in_reply_to_id: 601 }), reviewComment(601, 98)],
      },
    },
    /belong|another|different|not (on|in|part of)|does not exist|not found/i,
  );
});

test("replies refuse a PR that is not open", async (t) => {
  const f = await fixture(t);
  await assertRefused(f, { changes: { pull: { ...pull, state: "closed" } } }, /open/i);
});

test("replies refuse a PR that is not admitted", async (t) => {
  const f = await fixture(t);
  await assertRefused(
    f,
    {
      changes: {
        pull: {
          ...pull,
          user: { login: "stranger", id: 999, type: "User" },
          author_association: "NONE",
        },
      },
    },
    /admission|admitted/i,
  );
});

test("replies refuse a PR without exactly one closing issue", async (t) => {
  const f = await fixture(t);
  for (const body of ["No linked issue", "Closes #1\nCloses #2"])
    await assertRefused(
      f,
      { changes: { pull: { ...pull, body } } },
      /exactly one|claimed|closing|closes/i,
    );
});

test("replies refuse an issue without a recorded claim", async (t) => {
  const f = await fixture(t);
  const unclaimed = { ...claimed, claim: undefined };
  await assertRefused(
    f,
    {
      changes: {
        issueComments: [ledgerComment(701, unclaimed)],
        projectItems: projectItems("Ready"),
      },
    },
    /claim/i,
  );
});

test("replies refuse a PR head that is not the claimed branch in this repository", async (t) => {
  const f = await fixture(t);
  for (const changedHead of [
    { ...pull.head, ref: "feature/unrelated" },
    { ...pull.head, repo: { full_name: "stranger/service" } },
  ])
    await assertRefused(
      f,
      { changes: { pull: { ...pull, head: changedHead } } },
      /claim|branch|repository/i,
    );
});

test("replies refuse a PR carrying a pause or needs-human label", async (t) => {
  const f = await fixture(t);
  for (const name of [f.config.labels.paused, f.config.labels.needsHuman])
    await assertRefused(
      f,
      { changes: { pull: { ...pull, labels: [{ name }] } } },
      /paused|needs human/i,
    );
});

test("replies refuse an issue carrying a pause or needs-human label", async (t) => {
  const f = await fixture(t);
  for (const name of [f.config.labels.paused, f.config.labels.needsHuman])
    await assertRefused(
      f,
      { changes: { issue: { ...issue, labels: [{ name }] } } },
      /paused|needs human/i,
    );
});

test("replies refuse a pause recorded in the issue ledger", async (t) => {
  const f = await fixture(t);
  await assertRefused(
    f,
    { changes: { issueComments: [ledgerComment(701, { ...claimed, paused: true })] } },
    /paused/i,
  );
});

test("replies refuse a pause recorded in the PR ledger", async (t) => {
  const f = await fixture(t);
  await assertRefused(
    f,
    { changes: { pullLedger: [ledgerComment(799, { version: 1, number: 99, paused: true })] } },
    /paused/i,
  );
});

test("replies refuse work whose triage is no longer current", async (t) => {
  const f = await fixture(t);
  await assertRefused(f, { changes: { issue: { ...issue, body: "Changed scope" } } }, /triage/i);
});

test("replies refuse claimed work outside In Progress and Review", async (t) => {
  const f = await fixture(t);
  for (const status of ["Ready", "Done"])
    await assertRefused(
      f,
      { changes: { projectItems: projectItems(status) } },
      /claim|status|In Progress/i,
    );
});

test("both reply commands are state-changing for the freshness gate", () => {
  for (const { namespace } of commands) {
    assert.ok(STATE_CHANGING_COMMANDS.has(`${namespace} reply`), `${namespace} reply`);
    assert.ok(!READ_ONLY_COMMANDS.has(`${namespace} reply`), `${namespace} reply`);
  }
});

const readSource = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const humanResolves = /human operator[^.]*\bresolv|\bresolv[^.]*human operator/i;
const agentResolutionSteps =
  /thread is marked Resolved|mark the agent's thread Resolved|mark the agent's `?thread|leave it pending and report|leave resolution pending|report it as pending|leave that action pending for an authorized session/i;
const policySources = [
  "docs/review-guidelines.md",
  "docs/workflow.md",
  "docs/operations.md",
  "automation/policy/shared.md",
  "automation/skills/grait-orchestrator/SKILL.md",
  "automation/skills/grait-review/SKILL.md",
  "automation/skills/grait-fix/SKILL.md",
];

test("policy and skills assign review thread resolution to the human operator", async () => {
  for (const path of policySources)
    assert.match(await readSource(path), humanResolves, `${path} names who resolves threads`);
});

test("policy and skills contain no step for an agent to resolve threads or report resolution pending", async () => {
  for (const path of policySources)
    assert.doesNotMatch(await readSource(path), agentResolutionSteps, path);
});

test("policy and skills direct thread replies through the reply commands", async () => {
  for (const [path, namespaces] of [
    ["docs/operations.md", ["github", "orchestrator"]],
    ["automation/skills/grait-fix/SKILL.md", ["github"]],
    ["automation/skills/grait-review/SKILL.md", ["orchestrator"]],
  ]) {
    const text = await readSource(path);
    for (const namespace of namespaces)
      assert.ok(text.includes(`grait ${namespace} reply`), `${path}: grait ${namespace} reply`);
  }
});
