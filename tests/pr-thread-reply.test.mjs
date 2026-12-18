import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { READ_ONLY_COMMANDS, STATE_CHANGING_COMMANDS } from "../scripts/lib/freshness.mjs";
import {
  commands,
  head,
  replyId,
  replyUrl,
  unimplemented,
  issue,
  claimed,
  ledgerComment,
  pull,
  reviewComment,
  createProjectItems,
  createThreadReplyFixture,
  assertOnlyReplyWrites,
  assertRefused,
  assertPosted,
  writer,
  reviewer,
  readSourceFile,
} from "./helpers/pr-thread-reply.mjs";

test("github reply posts in the thread as the writer App and reports the recorded reply", async (t) => {
  const f = await createThreadReplyFixture(t);
  const result = await f.reply(writer);
  assertPosted(result, writer);
  assert.match(result.output, new RegExp(`\\b${replyId}\\b`));
  assert.ok(result.output.includes(replyUrl));
  assert.ok(result.output.includes("grait-writer[bot]"));
});

test("orchestrator reply posts in the thread as the reviewer App and reports the recorded reply", async (t) => {
  const f = await createThreadReplyFixture(t);
  const result = await f.reply(reviewer);
  assertPosted(result, reviewer);
  assert.match(result.output, new RegExp(`\\b${replyId}\\b`));
  assert.ok(result.output.includes(replyUrl));
  assert.ok(result.output.includes("grait-reviewer[bot]"));
});

test("a reply ID is normalized to the root comment of its thread", async (t) => {
  const f = await createThreadReplyFixture(t);
  for (const command of commands) assertPosted(await f.reply(command, { comment: "502" }), command);
});

test("replies are allowed for claimed work in Review without Green evidence, a clean tree or the issue branch", async (t) => {
  const f = await createThreadReplyFixture(t);
  await writeFile(join(f.directory, "src/uncommitted.txt"), "local work");
  assert.notEqual(f.git(["branch", "--show-current"]), "agent/issue-1");
  for (const command of commands)
    assertPosted(
      await f.reply(command, { changes: { projectItems: createProjectItems("In Review") } }),
      command,
    );
});

test("a reviewer reply is independent of the review assignment and records no review round", async (t) => {
  const f = await createThreadReplyFixture(t);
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
  const f = await createThreadReplyFixture(t);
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
  const f = await createThreadReplyFixture(t);
  for (const pr of ["0", "-3", "abc", "99x"]) await assertRefused(f, { pr }, /--pr|PR number/i);
});

test("replies refuse a non-positive or malformed comment ID", async (t) => {
  const f = await createThreadReplyFixture(t);
  for (const comment of ["0", "-5", "abc", "501/../1"])
    await assertRefused(f, { comment }, /--comment|comment ID/i);
});

test("replies refuse a missing body file option", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(f, { body: null }, /body/i);
});

test("replies refuse an unreadable body file", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(f, { body: join(f.directory, ".git/absent.md") }, /body|absent\.md/i);
});

test("replies refuse a blank body file", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(f, { body: f.blankPath }, /blank|empty/i);
});

test("replies refuse a comment that does not exist", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(
    f,
    { comment: "555" },
    /comment.*(not found|does not exist|not exist)|(not find|no such|no).*comment/i,
  );
});

test("replies refuse a comment that belongs to another PR", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(
    f,
    { comment: "601" },
    /belong|another|different|not (on|in|part of)|does not exist|not found/i,
  );
});

test("replies refuse a thread whose root comment belongs to another PR", async (t) => {
  const f = await createThreadReplyFixture(t);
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
  const f = await createThreadReplyFixture(t);
  await assertRefused(f, { changes: { pull: { ...pull, state: "closed" } } }, /open/i);
});

test("replies refuse a PR that is not admitted", async (t) => {
  const f = await createThreadReplyFixture(t);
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
  const f = await createThreadReplyFixture(t);
  for (const body of ["No linked issue", "Closes #1\nCloses #2"])
    await assertRefused(
      f,
      { changes: { pull: { ...pull, body } } },
      /exactly one|claimed|closing|closes/i,
    );
});

test("replies refuse an issue without a recorded claim", async (t) => {
  const f = await createThreadReplyFixture(t);
  const unclaimed = { ...claimed, claim: undefined };
  await assertRefused(
    f,
    {
      changes: {
        issueComments: [ledgerComment(701, unclaimed)],
        projectItems: createProjectItems("Ready"),
      },
    },
    /claim/i,
  );
});

test("replies refuse a PR head that is not the claimed branch in this repository", async (t) => {
  const f = await createThreadReplyFixture(t);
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
  const f = await createThreadReplyFixture(t);
  for (const name of [f.config.labels.paused, f.config.labels.needsHuman])
    await assertRefused(
      f,
      { changes: { pull: { ...pull, labels: [{ name }] } } },
      /paused|needs human/i,
    );
});

test("replies refuse an issue carrying a pause or needs-human label", async (t) => {
  const f = await createThreadReplyFixture(t);
  for (const name of [f.config.labels.paused, f.config.labels.needsHuman])
    await assertRefused(
      f,
      { changes: { issue: { ...issue, labels: [{ name }] } } },
      /paused|needs human/i,
    );
});

test("replies refuse a pause recorded in the issue ledger", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(
    f,
    { changes: { issueComments: [ledgerComment(701, { ...claimed, paused: true })] } },
    /paused/i,
  );
});

test("replies refuse a pause recorded in the PR ledger", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(
    f,
    { changes: { pullLedger: [ledgerComment(799, { version: 1, number: 99, paused: true })] } },
    /paused/i,
  );
});

test("replies refuse work whose triage is no longer current", async (t) => {
  const f = await createThreadReplyFixture(t);
  await assertRefused(f, { changes: { issue: { ...issue, body: "Changed scope" } } }, /triage/i);
});

test("replies refuse claimed work outside In Progress and Review", async (t) => {
  const f = await createThreadReplyFixture(t);
  for (const status of ["Ready", "Done"])
    await assertRefused(
      f,
      { changes: { projectItems: createProjectItems(status) } },
      /claim|status|In Progress/i,
    );
});

test("both reply commands are state-changing for the freshness gate", () => {
  for (const { namespace } of commands) {
    assert.ok(STATE_CHANGING_COMMANDS.has(`${namespace} reply`), `${namespace} reply`);
    assert.ok(!READ_ONLY_COMMANDS.has(`${namespace} reply`), `${namespace} reply`);
  }
});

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
    assert.match(await readSourceFile(path), humanResolves, `${path} names who resolves threads`);
});

test("policy and skills contain no step for an agent to resolve threads or report resolution pending", async () => {
  for (const path of policySources)
    assert.doesNotMatch(await readSourceFile(path), agentResolutionSteps, path);
});

test("policy and skills direct thread replies through the reply commands", async () => {
  for (const [path, namespaces] of [
    ["docs/operations.md", ["github", "orchestrator"]],
    ["automation/skills/grait-fix/SKILL.md", ["github"]],
    ["automation/skills/grait-review/SKILL.md", ["orchestrator"]],
  ]) {
    const text = await readSourceFile(path);
    for (const namespace of namespaces)
      assert.ok(text.includes(`grait ${namespace} reply`), `${path}: grait ${namespace} reply`);
  }
});
