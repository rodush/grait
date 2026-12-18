import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  requiredCheck,
  runLink,
  createPullRequestPublicationFixture,
  assertNoPullCreated,
  publishValidatedCandidate,
  approveCandidate,
  publishApprovedCandidate,
  maintainerReview,
} from "./helpers/pr-publication.mjs";

test("publisher opens a normal issue-linked PR by default after accepted Green for the exact head", async (t) => {
  const f = await createPullRequestPublicationFixture(t);
  const result = await f.publish();
  assert.equal(result.status, 0);
  const state = await f.state();
  assert.equal(state.pullRequests.length, 1);
  assert.equal(state.pullRequests[0].draft, false);
  assert.match(state.pullRequests[0].body, /Closes #1/);
  assert.equal(state.pullRequests[0].user.login, "grait-writer[bot]");
  assert.equal(state.pullRequests[0].head, "agent/issue-1");
  assert.equal(state.pullRequests[0].base, "main");
  assert.match(result.output, /https:\/\/github.com\/acme\/service\/pull\/99/);
  assert.ok(!state.calls.some(({ path }) => path.endsWith("/check-runs")));
});

test("check lookup reports the exact PR head with compact names conclusions and run links", async (t) => {
  const f = await createPullRequestPublicationFixture(t);
  const pending = await f.run("github.mjs", ["checks", "--pr", "99"]);
  assert.equal(pending.status, 0, pending.output);
  const pendingReport = JSON.parse(pending.output);
  assert.equal(pendingReport.head, f.head);
  assert.equal(pendingReport.ready, false);
  assert.equal(
    pendingReport.checks.find(({ name }) => name === requiredCheck.name)?.status,
    "in_progress",
  );

  const state = await f.state();
  state.checkRuns[0].status = "completed";
  state.checkRuns[0].conclusion = "success";
  await f.update({ checkRuns: state.checkRuns });
  const successful = await f.run("github.mjs", ["checks", "--pr", "99"]);
  assert.equal(successful.status, 0, successful.output);
  const successfulReport = JSON.parse(successful.output);
  assert.equal(successfulReport.head, f.head);
  assert.equal(successfulReport.ready, true);
  const check = successfulReport.checks.find(({ name }) => name === requiredCheck.name);
  assert.equal(check?.conclusion, "success");
  assert.equal(check?.detailsUrl, runLink);
  assert.doesNotMatch(successful.output, /PRIVATE_UNBOUNDED_CHECK_OUTPUT/);
  const checked = await f.state();
  const lookups = checked.calls.filter(({ path }) => path.endsWith("/check-runs"));
  assert.ok(lookups.length >= 2);
  assert.ok(
    lookups.every(({ path }) => path === `repos/acme/service/commits/${f.head}/check-runs`),
  );
  assert.ok(!checked.calls.some(({ path }) => path.endsWith("/logs")));
});

test("claimed issue verifies only changed acceptance files through Red and Green before publication", async (t) => {
  await publishValidatedCandidate(t);
});

test("an effective GitHub changes request reopens an approved exact-head handoff", async (t) => {
  const { f, greenHead, publishedReviews, issueComments, pullComments, next } =
    await publishApprovedCandidate(t);
  const changes = maintainerReview("CHANGES_REQUESTED", greenHead);
  const comment = maintainerReview("COMMENTED", greenHead);
  const superseded = [changes, maintainerReview("APPROVED", greenHead)];
  const ineffective = [
    [],
    [comment],
    [maintainerReview("PENDING", greenHead)],
    [maintainerReview("CHANGES_REQUESTED", f.head)],
    [changes, maintainerReview("DISMISSED", greenHead)],
    superseded,
  ];
  for (const reviews of ineffective) {
    await f.update({ publishedReviews: [...publishedReviews, ...reviews] });
    assert.notEqual((await next()).status, 0);
    const unchanged = await f.state();
    assert.deepEqual(unchanged.issueComments, issueComments);
    assert.deepEqual(unchanged.pullComments, pullComments);
  }

  const effective = [
    ...publishedReviews,
    ...superseded,
    maintainerReview("CHANGES_REQUESTED", greenHead, 43),
    maintainerReview("COMMENTED", greenHead, 43),
  ];
  await f.update({ publishedReviews: effective });
  const started = await next();
  assert.equal(started.status, 0, started.output);
  const handoff = JSON.parse(started.output);
  assert.equal(handoff.owner, "tester");
  assert.equal(handoff.phase, "tests");
  assert.equal(handoff.cycle, 2);
  assert.equal(handoff.head, greenHead);
  assert.equal(handoff.baseline, greenHead);
  assert.equal(handoff.branch, "agent/issue-1");
  const recorded = await f.state();
  assert.equal(recorded.projectItems[0].fieldValueByName.name, f.config.statuses.review);
  assert.deepEqual(recorded.pullComments, pullComments);
  assert.deepEqual(recorded.publishedReviews, effective);
  assert.notEqual((await next()).status, 0, "An active fix cycle cannot be restarted");
});

test("a changes request cannot reopen a handoff if the PR head changes while reading reviews", async (t) => {
  const { f, greenHead, publishedReviews, issueComments, pullComments, next } =
    await publishApprovedCandidate(t);
  const newHead = f.head;
  await f.update({
    publishedReviews: [...publishedReviews, maintainerReview("CHANGES_REQUESTED", greenHead)],
    headAfterReviews: newHead,
  });
  assert.notEqual((await next()).status, 0);
  const after = await f.state();
  assert.equal(after.remoteHead, newHead, "The review read must exercise the head change");
  assert.deepEqual(after.issueComments, issueComments);
  assert.deepEqual(after.pullComments, pullComments);
});

test("a failed required CI check authorizes a tester-first correction and fresh Green before review", async (t) => {
  const { f, greenHead } = await publishValidatedCandidate(t);
  const sync = await f.run("orchestrator.mjs", ["sync", "--pr", "99"]);
  assert.equal(sync.status, 0, sync.output);
  assert.equal(JSON.parse(sync.output).status, f.config.statuses.review);
  const original = (await f.state()).checkRuns[0];
  const failure = {
    ...original,
    head_sha: greenHead,
    status: "completed",
    conclusion: "failure",
  };
  const next = () => f.run("orchestrator.mjs", ["next", "--issue", "1", "--pr", "99", "--ci"]);
  const review = (prHead) => approveCandidate(f, prHead);

  for (const runs of [
    [],
    [{ ...failure, head_sha: f.head }],
    [{ ...failure, app: { id: requiredCheck.appId + 1 } }],
    [{ ...failure, status: "in_progress", conclusion: null }],
    [{ ...failure, conclusion: "success" }],
    [{ ...failure, conclusion: "skipped" }],
  ]) {
    await f.update({ checkRuns: runs });
    assert.notEqual(
      (await next()).status,
      0,
      "Only a failure of a required check authorizes correction",
    );
  }

  await f.update({ checkRuns: [failure] });
  const blocked = await review(greenHead);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.output, /required CI checks/i);
  assert.equal((await f.state()).publishedReviews?.length ?? 0, 0);

  const started = await next();
  assert.equal(started.status, 0, started.output);
  const cycle = JSON.parse(started.output);
  assert.equal(cycle.owner, "tester");
  assert.equal(cycle.baseline, greenHead);
  assert.equal(cycle.head, greenHead);
  assert.equal(cycle.cycle, 2);
  assert.equal((await f.state()).projectItems[0].fieldValueByName.name, f.config.statuses.review);
  assert.notEqual((await next()).status, 0, "An active correction cycle cannot be restarted");

  await writeFile(
    join(f.directory, "tests/regression.test.mjs"),
    'import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; test("full CI regression", () => assert.equal(readFileSync("src/regression.txt", "utf8"), "corrected"));',
  );
  f.git(["add", "tests"]);
  f.git(["commit", "-m", "test: reproduce CI regression"]);
  const redHead = f.git(["rev-parse", "HEAD"]);
  const expected = ["tests/regression.test.mjs::full CI regression"];
  const expectedPath = join(f.directory, ".git/ci-expected.json");
  await writeFile(expectedPath, JSON.stringify(expected));
  const red = await f.run("orchestrator.mjs", [
    "verify",
    "--issue",
    "1",
    "--phase",
    "red",
    "--expected",
    expectedPath,
  ]);
  assert.equal(red.status, 0, red.output);
  assert.equal(JSON.parse(red.output).owner, "implementer");
  await writeFile(join(f.directory, "src/regression.txt"), "corrected");
  f.git(["add", "src/regression.txt"]);
  f.git(["commit", "-m", "fix: correct CI regression"]);
  const corrected = f.git(["rev-parse", "HEAD"]);
  await f.update({
    remoteHead: corrected,
    checkRuns: [{ ...failure, id: failure.id + 1, head_sha: corrected, conclusion: "success" }],
  });
  const unverified = await review(corrected);
  assert.notEqual(unverified.status, 0);
  assert.match(unverified.output, /current-head Green/i);
  const green = await f.run("orchestrator.mjs", ["verify", "--issue", "1", "--phase", "green"]);
  assert.equal(green.status, 0, green.output);
  const result = JSON.parse(green.output);
  assert.equal(result.head, corrected);
  assert.equal(result.report.baseline, redHead);
  assert.deepEqual(result.report.passed, expected);
  const approved = await review(corrected);
  assert.equal(approved.status, 0, approved.output);
  assert.equal((await f.state()).publishedReviews[0].commit_id, corrected);
});

test("a distinct same-head branch success leaves a required PR merge failure ineligible for review", async (t) => {
  const f = await createPullRequestPublicationFixture(t);
  const original = (await f.state()).checkRuns[0];
  await f.update({
    checkRuns: [
      { ...original, status: "completed", conclusion: "failure" },
      {
        ...original,
        id: original.id + 1,
        name: "Branch validation",
        status: "completed",
        conclusion: "success",
      },
    ],
  });
  const lookup = await f.run("github.mjs", ["checks", "--pr", "99"]);
  assert.equal(lookup.status, 0, lookup.output);
  const checks = JSON.parse(lookup.output);
  assert.equal(checks.head, f.head);
  assert.equal(checks.ready, false);
  assert.equal(
    checks.required.find(({ name }) => name === requiredCheck.name)?.conclusion,
    "failure",
  );
});

test("publisher opens a normal PR for an accepted TDD exemption without Green evidence", async (t) => {
  const f = await createPullRequestPublicationFixture(t, { tdd: "missing", exempt: true });
  const result = await f.publish();
  assert.equal(result.status, 0);
  assert.equal((await f.state()).pullRequests[0].draft, false);
});

test("publisher permits an explicit draft for requested work in progress before Green", async (t) => {
  const f = await createPullRequestPublicationFixture(t, { tdd: "implementation" });
  const result = await f.publish(["--draft"]);
  assert.equal(result.status, 0);
  assert.equal((await f.state()).pullRequests[0].draft, true);
});

test("publisher rejects normal PR creation without current-head accepted Green", async (t) => {
  for (const tdd of ["missing", "implementation", "stale"]) {
    const f = await createPullRequestPublicationFixture(t, { tdd });
    const result = await f.publish();
    assert.notEqual(result.status, 0);
    assertNoPullCreated(await f.state());
  }
});

test("publisher rejects a remote head mismatch for normal and explicit draft PRs", async (t) => {
  for (const extra of [[], ["--draft"]]) {
    const f = await createPullRequestPublicationFixture(t);
    await f.update({ remoteHead: "c".repeat(40) });
    const result = await f.publish(extra);
    assert.notEqual(result.status, 0);
    assertNoPullCreated(await f.state());
  }
});

test("publisher still rejects dirty claimed branches before opening a PR", async (t) => {
  const f = await createPullRequestPublicationFixture(t);
  await writeFile(join(f.directory, "unrelated-user-work.txt"), "Preserve this work\n");
  const result = await f.publish();
  assert.notEqual(result.status, 0);
  assertNoPullCreated(await f.state());
});

test("publisher still rejects a checkout outside the claimed branch", async (t) => {
  const f = await createPullRequestPublicationFixture(t);
  f.git(["switch", "main"]);
  const result = await f.publish();
  assert.notEqual(result.status, 0);
  assertNoPullCreated(await f.state());
});
