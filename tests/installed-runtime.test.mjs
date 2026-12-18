import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSetupServiceFixture } from "./helpers/setup-fixture.mjs";
import {
  variables,
  issue,
  stateComment,
  createInstalledPackageDirectory,
  createInstalledRuntimeFixture,
  reviewCurrentHead,
} from "./helpers/installed-runtime.mjs";

test("installed runtime dispatches both command help pages from an application subdirectory", async (t) => {
  const f = await createInstalledRuntimeFixture(t);
  for (const command of ["orchestrator", "github"]) {
    const result = await f.run([command, "--help"]);
    assert.equal(
      result.status,
      0,
      "Installed command help must work without target implementation files",
    );
    assert.match(result.output, command === "orchestrator" ? /claim.*--issue/s : /push.*--issue/s);
  }
  for (const path of ["scripts", "package.json", "node_modules"])
    assert.equal(existsSync(join(f.directory, path)), false);
});

test("installed orchestrator loads target configuration and Project status through fake services", async (t) => {
  const f = await createInstalledRuntimeFixture(t);
  const result = await f.run(["orchestrator", "status"]);
  assert.equal(result.status, 0, "Installed status must discover the application repository root");
  const items = JSON.parse(result.output.trim());
  assert.equal(items[0].issue, 1);
  assert.equal(items[0].status, "In Progress");
  const calls = (await f.state()).calls;
  assert.ok(calls.some(({ path }) => path === "graphql"));
  assert.equal(
    calls.some(
      ({ method, path }) =>
        method !== "GET" && !["graphql"].includes(path) && !path.endsWith("/access_tokens"),
    ),
    false,
  );
});

test("installed orchestrator refuses an inactive target before remote work", async (t) => {
  const f = await createInstalledRuntimeFixture(t, { active: false });
  const result = await f.run(["orchestrator", "claim", "--issue", "1"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /not activated|activat.*host|host.*activat/i);
  assert.equal((await f.state()).calls.length, 0);
});

test("installed orchestrator claims accepted Ready work using the writer identity", async (t) => {
  const f = await createInstalledRuntimeFixture(t, { claimed: false });
  const result = await f.run(["orchestrator", "claim", "--issue", "1"]);
  assert.equal(
    result.status,
    0,
    "Installed claim must preserve existing readiness and ledger policy",
  );
  assert.equal(JSON.parse(result.output.trim()).branch, "agent/issue-1");
  const state = await f.state();
  assert.ok(
    state.calls.some(
      ({ path, method, identity }) =>
        path === "repos/acme/service/issues/comments/701" &&
        method === "PATCH" &&
        identity === "writer",
    ),
  );
  assert.ok(
    state.calls.some(
      ({ path, body }) =>
        path === "graphql" && body.query.includes("updateProjectV2ItemFieldValue"),
    ),
  );
  assert.match(state.issueComments[0].body, /"claim"/);
  assert.doesNotMatch(state.issueComments[0].body, /"pendingClaim"/);
});

test("installed publisher and reviewer preserve exact-head evidence and independent identities", async (t) => {
  const f = await createInstalledRuntimeFixture(t);
  const body = join(f.directory, ".git/pr-body.md");
  await writeFile(body, "Deliver accepted behavior. Validation passed.\n");
  const result = await f.run([
    "github",
    "pr",
    "--issue",
    "1",
    "--title",
    "feat: deliver accepted behavior",
    "--body-file",
    body,
  ]);
  assert.equal(result.status, 0, "Installed publisher must open an issue-linked ready PR");
  assert.equal((await f.state()).pullRequests[0].draft, false);
  const payload = join(f.directory, ".git/review.json");
  await writeFile(
    payload,
    JSON.stringify({
      version: 1,
      pr: 99,
      head: f.head,
      round: 1,
      verdict: "APPROVE",
      blockers: [],
      rethink: false,
      conflicts: false,
      body: "Accepted behavior verified at the exact head.",
      comments: [],
    }),
  );
  const review = await f.run(["orchestrator", "review", "--pr", "99", "--file", payload]);
  assert.equal(review.status, 0, "Installed reviewer must publish through its separate App");
  const state = await f.state();
  assert.equal(state.pullRequests[0].user.login, "grait-writer[bot]");
  assert.equal(state.publishedReviews[0].user.login, "grait-reviewer[bot]");
  assert.equal(state.publishedReviews[0].commit_id, f.head);
  assert.ok(
    state.calls.some(
      ({ path, method, identity, body }) =>
        path.endsWith(`/statuses/${f.head}`) &&
        method === "POST" &&
        identity === "writer" &&
        body.state === "success",
    ),
  );
  assert.equal(
    state.calls.some(({ path }) => /\/merge$|\/releases$/.test(path)),
    false,
  );
});

test("installed publisher rejects stale Green evidence before creating a PR", async (t) => {
  const f = await createInstalledRuntimeFixture(t, { headState: "stale" });
  const body = join(f.directory, ".git/pr-body.md");
  await writeFile(body, "Accepted behavior.\n");
  const result = await f.run([
    "github",
    "pr",
    "--issue",
    "1",
    "--title",
    "feat: deliver accepted behavior",
    "--body-file",
    body,
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Green.*exact|current.head.*Green|exact.*Green/i);
  assert.equal((await f.state()).pullRequests?.length || 0, 0);
});

test("installed verifier resolves its Node adapter from the package rather than the target", async (t) => {
  const installed = await createInstalledPackageDirectory(t);
  const modulePath = installed.cli;
  assert.ok(
    existsSync(modulePath),
    "The installed distribution must supply its verification runtime",
  );
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY/i.test(key)) delete env[key];
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const bundle = await import(${JSON.stringify(pathToFileURL(modulePath).href)}); if (typeof bundle.verifyCommits !== "function") process.exitCode = 1;`,
    ],
    { env, encoding: "utf8", timeout: 60000 },
  );
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, "The compiled CLI exports its verifier without executing commands");
  assert.equal(probe.stdout, "");
  assert.equal(probe.stderr, "");
  const { verifyCommits } = await import(pathToFileURL(modulePath));
  const f = await createSetupServiceFixture();
  t.after(() => f.close());
  for (const path of ["scripts", "package.json", "package-lock.json", "node_modules"])
    await rm(join(f.directory, path), { recursive: true, force: true });
  await mkdir(join(f.directory, "tests"), { recursive: true });
  await writeFile(
    join(f.directory, "tests/outcome.test.mjs"),
    'import test from "node:test"; import assert from "node:assert/strict"; test("accepted outcome", () => assert.equal(1, 1));\n',
  );
  f.git(["add", "--all"]);
  f.git(["commit", "--quiet", "-m", "test: passing application baseline"]);
  const baseline = f.git(["rev-parse", "HEAD"]);
  await writeFile(
    join(f.directory, "tests/outcome.test.mjs"),
    'import test from "node:test"; import assert from "node:assert/strict"; test("accepted outcome", () => assert.equal(1, 2));\n',
  );
  f.git(["add", "--all"]);
  f.git(["commit", "--quiet", "-m", "test: failing application candidate"]);
  const head = f.git(["rev-parse", "HEAD"]);
  const report = await verifyCommits({
    root: f.directory,
    baseline,
    head,
    phase: "red",
    expectedFailures: ["tests/outcome.test.mjs::accepted outcome"],
    issue: 1,
    acceptanceDigest: "a".repeat(64),
    runner: { install: [], command: [process.execPath, "{nodeAdapter}", "tests/*.test.mjs"] },
  });
  assert.deepEqual(report.failed, [
    { id: "tests/outcome.test.mjs::accepted outcome", kind: "assertion" },
  ]);
  assert.deepEqual(report.infrastructureErrors, []);
  assert.equal(existsSync(join(f.directory, "scripts")), false);
  assert.deepEqual(await readdir(join(installed.directory, "dist")), ["cli.mjs"]);
});

test("installed claim reuses ready ledger state after an App rename and rejects lookalike authors", async (t) => {
  const f = await createInstalledRuntimeFixture(t, { claimed: false });
  await f.update({
    remoteApps: { writer: { slug: "renamed-writer" } },
    issue: { ...issue, user: { login: "renamed-writer[bot]", id: 10001, type: "Bot" } },
    issueComments: [
      { ...stateComment(f.record), user: { login: "renamed-writer[bot]", id: 10001, type: "Bot" } },
      {
        ...stateComment({ version: 1, number: 1, paused: true }),
        id: 702,
        user: { login: "grait-writer[bot]", id: 99999, type: "Bot" },
      },
    ],
  });
  const result = await f.run(["orchestrator", "claim", "--issue", "1"]);
  assert.equal(result.status, 0, "Stable ownership must survive a writer rename");
  const state = await f.state();
  assert.match(state.issueComments[0].body, /"claim"/);
  assert.match(state.issueComments[1].body, /"paused":true/);
  assert.ok(
    state.calls.some(({ path, method }) => path.endsWith("/comments/701") && method === "PATCH"),
  );
  assert.ok(
    !state.calls.some(({ path, method }) => path.endsWith("/comments/702") && method === "PATCH"),
  );
});

test("installed claim requires reconciliation for duplicate ledger comments with the same bot ID", async (t) => {
  const f = await createInstalledRuntimeFixture(t, { claimed: false });
  await f.update({
    issueComments: [
      stateComment(f.record),
      {
        ...stateComment(f.record),
        id: 702,
        user: { login: "renamed-writer[bot]", id: 10001, type: "Bot" },
      },
    ],
  });
  const result = await f.run(["orchestrator", "claim", "--issue", "1"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /multiple|duplicat|ambiguous/i);
  assert.ok(
    !(await f.state()).calls.some(
      ({ path, method }) => path.endsWith("/comments/701") && method === "PATCH",
    ),
  );
});

test("installed review preserves existing history and accepts a renamed reviewer by bot ID", async (t) => {
  const f = await createInstalledRuntimeFixture(t);
  const olderHead = "d".repeat(40);
  await f.update({
    remoteApps: { writer: { slug: "renamed-writer" }, reviewer: { slug: "renamed-reviewer" } },
    pullActor: { login: "renamed-writer[bot]", id: 10001, type: "Bot" },
    publishedReviewer: { login: "renamed-reviewer[bot]", id: 20001, type: "Bot" },
    prComments: [
      {
        ...stateComment(
          {
            version: 1,
            number: 99,
            reviews: [
              {
                head: olderHead,
                round: 1,
                verdict: "REQUEST_CHANGES",
                blockers: ["previous-finding"],
              },
            ],
          },
          99,
        ),
        user: { login: "renamed-writer[bot]", id: 10001, type: "Bot" },
      },
    ],
  });
  const result = await reviewCurrentHead(f, 2);
  assert.equal(
    result.status,
    0,
    "A reviewer rename must not break publication or discard earlier rounds",
  );
  const state = await f.state();
  assert.equal(state.prComments.length, 1);
  assert.ok(state.prComments[0].body.includes(olderHead));
  assert.ok(state.prComments[0].body.includes(f.head));
  assert.equal(state.publishedReviews[0].user.id, 20001);
  assert.ok(
    state.calls.some(({ path, body }) => path.includes("/statuses/") && body?.state === "success"),
  );
});

test("installed review never treats a familiar login with a different bot ID as reviewer approval", async (t) => {
  const f = await createInstalledRuntimeFixture(t);
  await f.update({
    publishedReviewer: { login: "grait-reviewer[bot]", id: 99999, type: "Bot" },
  });
  const result = await reviewCurrentHead(f, 1);
  assert.notEqual(result.status, 0);
  assert.ok(
    !(await f.state()).calls.some(
      ({ path, body }) => path.includes("/statuses/") && body?.state === "success",
    ),
  );
});

test("installed orchestrator authorizes complete numeric bindings without display login variables", async (t) => {
  const f = await createInstalledRuntimeFixture(t);
  await f.update({ variables: variables.filter(({ name }) => !name.endsWith("_LOGIN")) });
  const result = await f.run(["orchestrator", "status"]);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.output.trim())[0].issue, 1);
});
