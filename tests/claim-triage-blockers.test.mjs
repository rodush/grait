import test from "node:test";
import assert from "node:assert/strict";
import {
  completedBlocker,
  createOrchestratorFixture,
  createReviewRecoveryFixture,
  nativeBlockerNumber,
  openNativeDependency,
  proceeds,
  repo,
} from "./helpers/local-orchestrator.mjs";

const blockerReference = `${repo}#${nativeBlockerNumber}`;
const incompleteBlockerRefusal =
  /Blocking dependencies must be completed successfully|triage again/;

test("claim proceeds when a completed blocker was added to a Ready story after triage", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  f.blockers.set(1, [completedBlocker()]);

  const claim = await proceeds(() => f.newOrchestrator().claim(1));
  assert.equal(claim.issue, 1);
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("claim resumes an In Progress claim after a completed blocker was added", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  const original = await f.orchestrator.claim(1);
  f.blockers.set(1, [completedBlocker()]);

  const resumed = await proceeds(() => f.newOrchestrator().claim(1));
  assert.deepEqual(resumed, original);
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("claim proceeds when a recorded completed blocker was removed after triage", async () => {
  const f = createOrchestratorFixture();
  f.blockers.set(1, [completedBlocker()]);
  await f.orchestrator.ready(1, f.assessment({ blockers: [blockerReference] }));
  f.blockers.set(1, []);

  const claim = await proceeds(() => f.newOrchestrator().claim(1));
  assert.equal(claim.issue, 1);
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("claim refuses a Ready story after an open blocker was added", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  openNativeDependency(f);

  await assert.rejects(() => f.newOrchestrator().claim(1), incompleteBlockerRefusal);
  assert.equal(f.item.status, f.config.statuses.ready);
});

test("claim refuses a Ready story whose recorded blocker was reopened", async () => {
  const f = createOrchestratorFixture();
  const blocker = completedBlocker();
  f.blockers.set(1, [blocker]);
  await f.orchestrator.ready(1, f.assessment({ blockers: [blockerReference] }));
  blocker.state = "open";
  delete blocker.state_reason;

  await assert.rejects(
    () => f.newOrchestrator().claim(1),
    /Blocking dependencies must be completed successfully/,
  );
  assert.equal(f.item.status, f.config.statuses.ready);
});

test("claim on an In Progress story with an added open blocker keeps rescope guidance", async () => {
  const f = createOrchestratorFixture();
  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);
  openNativeDependency(f);

  await assert.rejects(() => f.newOrchestrator().claim(1), /rescope/);
  assert.equal(f.item.status, f.config.statuses.inProgress);
});

test("ready still requires the assessment blockers to match native blockers exactly", async () => {
  const f = createOrchestratorFixture();
  f.blockers.set(1, [completedBlocker()]);

  await assert.rejects(
    () => f.orchestrator.ready(1, f.assessment()),
    /Triage blockers must match the native GitHub blocking dependencies/,
  );
  assert.equal(f.item.status, f.config.statuses.backlog);
});

test("resume-review proceeds for a Review claim after a completed blocker was added", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  f.blockers.set(1, [completedBlocker()]);

  const result = await proceeds(f.resume);
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
  assert.equal(f.item.status, f.config.statuses.review);
});

test("resume-review proceeds for a Review claim after a recorded completed blocker was removed", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  const { state } = await f.orchestrator.ledger.load(1);
  state.triage = { ...state.triage, blockers: [blockerReference] };
  await f.orchestrator.ledger.save(1);
  f.blockers.set(1, []);

  const result = await proceeds(f.resume);
  assert.equal(result.action, "review");
  assert.equal(result.head, f.candidate);
});

test("resume-review refuses a Review claim after an open blocker was added", async (t) => {
  const f = await createReviewRecoveryFixture(t, "docs");
  openNativeDependency(f);

  await assert.rejects(f.resume, /reconcile|Blocking dependencies must be completed successfully/);
  const state = await f.ledger(1);
  assert.deepEqual(state.tdd, f.previousTdd);
  assert.deepEqual(state.claim, f.claim);
  assert.equal(f.item.status, f.config.statuses.review);
});
