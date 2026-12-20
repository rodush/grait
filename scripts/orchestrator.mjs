import { isEntrypoint } from "./lib/entrypoint.mjs";
import { bundledRuntime } from "./lib/runtime-resources.mjs";
import { parseArgs } from "node:util";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { command, withoutCredentials, requireSubscription } from "./lib/setup-process.mjs";
import { hasCurrentGreen, LocalOrchestrator } from "./lib/orchestrator.mjs";
import { localContext } from "./lib/local-context.mjs";
import { harnessArguments } from "./lib/harness-runtime.mjs";
import { resolveRoleProfile } from "./lib/role-profiles.mjs";
import { assertWorkerCheckout, withWorkerHandoff } from "./lib/worker-handoff.mjs";
import {
  acceptedRedOf,
  assertAuthoredChanges,
  createHandoff,
  assertRoleChanges,
  assertTddWriteScopes,
  handoffToImplementer,
  completeImplementation,
  completeTestFreeCorrection,
  returnToTester,
  handOffCorrection,
} from "./lib/tdd.mjs";
import {
  hasPublishedBranch,
  fetchRemoteTip,
  gateCliFreshness,
  missingGreenMessage,
} from "./lib/freshness.mjs";
import { readReplyRequest } from "./lib/thread-reply.mjs";
import {
  assertExistingTestEdits,
  implementerChangedPaths,
  reviewGit,
} from "./lib/review-recovery.mjs";
import {
  assertApplicationRunner,
  changedTestFiles,
  selectTestFiles,
  verifyCommits,
} from "./lib/verification.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  DECISION_ACTIONS,
  HARNESS,
  MIN_CORRECTION_CYCLE,
  ORCHESTRATOR_COMMANDS,
  ROLES,
  SKILL_ROOTS,
  TDD_STAGES,
  TEST_FILES_PLACEHOLDER,
  WORKER_ROLES,
  WORKFLOW_ROLES,
} from "./lib/constants.mjs";
import {
  issueDirectory,
  repositoryCloneUrl,
  roleName,
  skillPath,
  worktreesDirectory,
} from "./lib/naming.mjs";

/**
 * Accepts a rewritten branch only while the tester owns it and the central repository has no
 * branch of this name.
 * @param {object} options Local context, current handoff record, and local head.
 * @returns {Promise<void>} Throws when the rewrite is not allowed.
 */
async function assertUnpublishedRewrite({ context, tdd, head }) {
  if (tdd.owner !== ROLES.TESTER)
    throw new Error(
      `Recorded head ${tdd.head} is not an ancestor of ${head}; only a tester-owned Red may follow a branch rewrite`,
    );
  if (
    (
      await command("git", ["merge-base", "--is-ancestor", tdd.baseline, head], {
        allowFailure: true,
      })
    ).code !== 0
  )
    throw new Error(`Recorded baseline ${tdd.baseline} is not an ancestor of ${head}`);
  // Any central branch of this name counts as published, whether or not it holds the old head.
  if (
    await hasPublishedBranch({
      root: process.cwd(),
      git: command,
      repo: context.repo,
      branch: tdd.branch,
      token: context.api.token,
    })
  )
    throw new Error(
      `Branch ${tdd.branch} is published in ${context.repo}; a published branch cannot be rewritten`,
    );
}

/** Command-line options that only `orchestrator` accepts. */
const ORCHESTRATOR_OPTIONS = Object.freeze({
  ROLE: "role",
  PHASE: "phase",
  EXPECTED: "expected",
  REASON: "reason",
  SETUP_REVIEW: "setup-review",
  CI: "ci",
  RELEASE_ASSIGNMENT: "release-assignment",
});

/**
 * Resolves the canonical path for the requested skill.
 * @param {string} engine Native harness identifier.
 * @param {string} role Workflow role.
 * @returns {string} Repository-relative skill file path.
 */
function roleSkillPath(engine, role) {
  return skillPath(SKILL_ROOTS[engine], roleName(role));
}

/**
 * Runs the local orchestrator CLI workflow.
 * @returns {Promise<void>} Resolves after the selected workflow command completes.
 */
export async function orchestratorMain() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean" },
      [CLI_OPTIONS.ISSUE]: { type: "string" },
      [CLI_OPTIONS.PR]: { type: "string" },
      [CLI_OPTIONS.FILE]: { type: "string" },
      [CLI_OPTIONS.COMMENT]: { type: "string" },
      [CLI_OPTIONS.BODY_FILE]: { type: "string" },
      [ORCHESTRATOR_OPTIONS.ROLE]: { type: "string" },
      [ORCHESTRATOR_OPTIONS.PHASE]: { type: "string" },
      [ORCHESTRATOR_OPTIONS.EXPECTED]: { type: "string" },
      [ORCHESTRATOR_OPTIONS.REASON]: { type: "string" },
      [ORCHESTRATOR_OPTIONS.SETUP_REVIEW]: { type: "boolean" },
      [ORCHESTRATOR_OPTIONS.CI]: { type: "boolean" },
      [ORCHESTRATOR_OPTIONS.RELEASE_ASSIGNMENT]: { type: "string" },
    },
  });
  const task = positionals[0] || ORCHESTRATOR_COMMANDS.START;
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      "Local GRAIT orchestrator\n\nstart                         Launch the native subscription-backed harness\nready --issue N --file JSON    Accept current triage against native blockers\nrescope --issue N --file JSON  Accept changed scope for an In Progress claim\nclaim --issue N                Reserve one of five Project story slots\nworktree --issue N             Prepare/reuse the claimed issue branch\nworker --issue N --role test|implement|fix  Launch a native session at that worktree\nverify --issue N --phase red|green [--expected FILE]  Verify committed snapshots and hand off\nhandoff --issue N --reason TEXT   Return test ownership for a correction\nnext --issue N --pr N [--ci]   Start a review-driven fix or recover from required CI failure\nready-pr --pr N                Mark the exact Green head ready for review\nresume-review --pr N [--release-assignment ID]  Refresh stale Green and reserve a review\nreview --pr N --file JSON      Publish exact-head review using the reviewer App\nreply --pr N --comment ID --body-file PATH  Reply in a PR review thread using the reviewer App\nsync --pr N                   Update Project status; Done requires a merged PR\nstatus                        Show the Project queue\n\nUse one orchestrator host per Project. See docs/operations.md.",
    );
    return;
  }
  if (!Object.values(ORCHESTRATOR_COMMANDS).includes(task))
    throw new Error("Unknown orchestrator operation; use --help");
  if (
    values[ORCHESTRATOR_OPTIONS.CI] &&
    (task !== ORCHESTRATOR_COMMANDS.NEXT || !values[CLI_OPTIONS.ISSUE])
  )
    throw new Error("Use --ci only with next --issue N --pr N");
  if (
    values[ORCHESTRATOR_OPTIONS.RELEASE_ASSIGNMENT] !== undefined &&
    task !== ORCHESTRATOR_COMMANDS.RESUME_REVIEW
  )
    throw new Error("Use --release-assignment only with resume-review --pr N");
  if (task === ORCHESTRATOR_COMMANDS.START) {
    const context = await localContext();
    try {
      new LocalOrchestrator(context);
    } finally {
      await context.store.release();
    }
    const config = context.config;
    const env = {
      ...withoutCredentials(),
      ...(config.engine === HARNESS.COPILOT
        ? { COPILOT_SUBAGENT_MAX_CONCURRENT: String(config.maxConcurrentWorkers) }
        : {}),
    };
    await requireSubscription(config.engine);
    await command(
      config.engine,
      harnessArguments(config.engine, {
        role: WORKFLOW_ROLES.ORCHESTRATOR,
        profile: resolveRoleProfile(config, config.engine, WORKFLOW_ROLES.ORCHESTRATOR),
        prompt: `Apply the grait-orchestrator skill at ${roleSkillPath(config.engine, WORKFLOW_ROLES.ORCHESTRATOR)}. Manage this repository's Project queue and delegate specialist sub-agents locally in assigned worktrees. Resume existing claims and prioritize Review. Select and claim eligible Ready stories independently while Project and worker capacity permit. Honor the claim command's admission checks. Use the native subscription login. Check pause state before each stage. Humans merge and release.`,
      }),
      { interactive: true, env },
    );
    return;
  }
  const reply = task === ORCHESTRATOR_COMMANDS.REPLY ? await readReplyRequest(values) : undefined;
  const number = Number(values[CLI_OPTIONS.ISSUE] || values[CLI_OPTIONS.PR]);
  if (
    task !== ORCHESTRATOR_COMMANDS.STATUS &&
    (!/^[1-9]\d*$/.test(values[CLI_OPTIONS.ISSUE] || values[CLI_OPTIONS.PR] || "") ||
      !Number.isSafeInteger(number))
  )
    throw new Error("Provide a positive --issue or --pr number");
  if (values[ORCHESTRATOR_OPTIONS.SETUP_REVIEW] && task !== ORCHESTRATOR_COMMANDS.REVIEW)
    throw new Error(
      "--setup-review only publishes an operator-authorized setup review; it cannot start agent work",
    );
  if (
    task === ORCHESTRATOR_COMMANDS.RESCOPE &&
    (!values[CLI_OPTIONS.ISSUE] || values[CLI_OPTIONS.PR] || !values[CLI_OPTIONS.FILE])
  )
    throw new Error("Use rescope --issue N --file with the current ready triage JSON");
  if (
    task === ORCHESTRATOR_COMMANDS.RESUME_REVIEW &&
    (!values[CLI_OPTIONS.PR] || values[CLI_OPTIONS.ISSUE])
  )
    throw new Error("Use resume-review --pr N");
  await gateCliFreshness(`${CLI_COMMANDS.ORCHESTRATOR} ${task}`, { git: command });
  const review =
    task === ORCHESTRATOR_COMMANDS.REVIEW && values[CLI_OPTIONS.FILE]
      ? JSON.parse(await readFile(values[CLI_OPTIONS.FILE], "utf8"))
      : undefined;
  const context = await localContext({
    trustedConfig: task === ORCHESTRATOR_COMMANDS.RESUME_REVIEW || review?.assignment !== undefined,
    reviewer: task === ORCHESTRATOR_COMMANDS.REVIEW || Boolean(reply),
    setupReview: values[ORCHESTRATOR_OPTIONS.SETUP_REVIEW],
  });
  let launch;
  try {
    const orchestrator = new LocalOrchestrator(context);
    let result;
    if (reply) {
      result = await orchestrator.reply(reply, { reviewer: true });
    } else if (task === ORCHESTRATOR_COMMANDS.STATUS) {
      const recoveries = await orchestrator.reviewRecoveries();
      result = context.project.items.map((item) => {
        const repository = item.content?.repository?.nameWithOwner;
        const issue = item.content?.number;
        const reviewRecovery =
          !item.isArchived &&
          item.status === context.config.statuses.review &&
          item.content?.__typename === "Issue" &&
          repository?.toLowerCase() === context.repo.toLowerCase() &&
          recoveries.get(issue);
        return {
          repository,
          issue,
          title: item.content?.title,
          status: item.status,
          ...(reviewRecovery && { reviewRecovery }),
        };
      });
    } else if (task === ORCHESTRATOR_COMMANDS.RESUME_REVIEW) {
      result =
        values[ORCHESTRATOR_OPTIONS.RELEASE_ASSIGNMENT] === undefined
          ? await orchestrator.resumeReview(number)
          : await orchestrator.releaseReview(
              number,
              values[ORCHESTRATOR_OPTIONS.RELEASE_ASSIGNMENT],
            );
    } else if (
      [
        ORCHESTRATOR_COMMANDS.READY,
        ORCHESTRATOR_COMMANDS.RESCOPE,
        ORCHESTRATOR_COMMANDS.REVIEW,
      ].includes(task)
    ) {
      if (!values[CLI_OPTIONS.FILE])
        throw new Error("Provide --file with the triage assessment or review JSON");
      result = await orchestrator[task](
        number,
        task === ORCHESTRATOR_COMMANDS.REVIEW
          ? review
          : JSON.parse(await readFile(values[CLI_OPTIONS.FILE], "utf8")),
      );
    } else if (
      [
        ORCHESTRATOR_COMMANDS.VERIFY,
        ORCHESTRATOR_COMMANDS.HANDOFF,
        ORCHESTRATOR_COMMANDS.NEXT,
      ].includes(task)
    ) {
      await orchestrator.claim(number);
      const { state } = await orchestrator.ledger.load(number);
      let tdd = state.tdd;
      if (!tdd) throw new Error("Prepare the claimed worktree before TDD handoffs");
      assertApplicationRunner(context.config.tdd?.runner);
      assertTddWriteScopes(context.config);
      const head = (await command("git", ["rev-parse", "HEAD"])).stdout.trim();
      const branch = (await command("git", ["branch", "--show-current"])).stdout.trim();
      if (branch !== tdd.branch || (await command("git", ["status", "--porcelain"])).stdout.trim())
        throw new Error("A handoff requires a clean committed issue branch");
      if (
        (
          await command("git", ["merge-base", "--is-ancestor", tdd.head, head], {
            allowFailure: true,
          })
        ).code !== 0
      ) {
        await assertUnpublishedRewrite({ context, tdd, head });
        // The rewrite dropped the recorded head, so its evidence and accepted Red cannot carry over.
        tdd = state.tdd = { ...tdd, head: tdd.baseline, redHead: null, evidence: [] };
        delete tdd.testFiles;
        delete tdd.acceptedRed;
      }
      // A tester-owned correction cycle that adds no test IDs closes with Green alone or hands
      // the fix to the implementer, both under the accepted Red.
      const testFree =
        tdd.owner === ROLES.TESTER &&
        tdd.cycle >= MIN_CORRECTION_CYCLE &&
        (task === ORCHESTRATOR_COMMANDS.HANDOFF ||
          (task === ORCHESTRATOR_COMMANDS.VERIFY &&
            values[ORCHESTRATOR_OPTIONS.PHASE] === TDD_STAGES.GREEN));
      const authoring =
        task !== ORCHESTRATOR_COMMANDS.NEXT && (tdd.owner === ROLES.IMPLEMENTER || testFree);
      const { paths: changedPaths, trustedBase } = authoring
        ? await implementerChangedPaths({
            root: process.cwd(),
            git: command,
            repo: context.repo,
            token: context.api.token,
            config: context.config,
            resolveBase: async () =>
              fetchRemoteTip({
                root: process.cwd(),
                git: command,
                repo: context.repo,
                defaultBranch: (await context.api.request(`repos/${context.repo}`)).default_branch,
                token: context.api.token,
              }),
            redHead: tdd.head,
            head,
          })
        : {
            paths: (
              await command("git", ["diff", "--no-renames", "--name-only", "-z", tdd.head, head])
            ).stdout
              .split("\0")
              .filter(Boolean),
          };
      if (task === ORCHESTRATOR_COMMANDS.NEXT) {
        const prNumber = Number(values[CLI_OPTIONS.PR]);
        if (!/^[1-9]\d*$/.test(values[CLI_OPTIONS.PR] || "") || !Number.isSafeInteger(prNumber))
          throw new Error("Provide a positive --pr number for the correction");
        const pr = await context.api.request(`repos/${context.repo}/pulls/${prNumber}`);
        const fixContext = { prNumber, issue: number, branch, head };
        if (values[ORCHESTRATOR_OPTIONS.CI]) {
          // Review recovery recorded the Green it refused on a head past the recorded Green.
          const refusedGreen =
            state.refusedGreen?.head === head &&
            state.refusedGreen.previousHead === tdd.head &&
            tdd.phase === TDD_STAGES.REVIEW;
          if ((!hasCurrentGreen(state, head) && !refusedGreen) || state.fixPR)
            throw new Error(
              "CI correction requires the previous Green handoff, or a Green refused by resume-review, at this exact head",
            );
          await orchestrator.authorizeCiFix(pr, fixContext, { refusedGreen });
        } else {
          const { state: reviewState } = await orchestrator.ledger.load(pr.number);
          const decision = (await import("./lib/policy.mjs")).loopDecision(
            reviewState.reviews || [],
            context.config,
          );
          if (!hasCurrentGreen(state, head)) {
            const root = process.cwd();
            const prHead = pr.head.sha;
            // Ancestry of a remote-only PR head needs its commit locally.
            if (state.tdd.phase === TDD_STAGES.REVIEW && ![head, state.tdd.head].includes(prHead))
              await reviewGit(
                { root, git: command, repo: context.repo, token: context.api.token },
                [prHead],
              );
            throw new Error(
              await missingGreenMessage({
                root,
                git: command,
                pr: prNumber,
                recordedHead: state.tdd.head,
                phase: state.tdd.phase,
                head: prHead,
                localHead: head,
              }),
            );
          }
          if (pr.head.sha !== head) {
            const root = process.cwd();
            const run = await reviewGit(
              { root, git: command, repo: context.repo, token: context.api.token },
              [pr.head.sha],
            );
            // A local head ahead of the PR is unpublished work, which the refusal below covers.
            if ((await run(["merge-base", "--is-ancestor", pr.head.sha, head], true)).code !== 0)
              throw new Error(
                await missingGreenMessage({
                  root,
                  git: command,
                  pr: prNumber,
                  recordedHead: state.tdd.head,
                  phase: state.tdd.phase,
                  head: pr.head.sha,
                }),
              );
          }
          if (
            pr.head.sha !== head ||
            (pr.head.ref && pr.head.ref !== tdd.branch) ||
            (pr.head.repo?.full_name &&
              pr.head.repo.full_name.toLowerCase() !== context.repo.toLowerCase()) ||
            !(pr.body || "").match(
              new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${number}\\b`, "i"),
            ) ||
            reviewState.paused ||
            !hasCurrentGreen(state, head) ||
            state.fixPR ||
            (![DECISION_ACTIONS.FIX, DECISION_ACTIONS.RETHINK].includes(decision.action) &&
              !(await orchestrator.githubReviewAllowsFix(pr, fixContext, reviewState)))
          )
            throw new Error(
              "A new fix cycle needs an accepted current-head review and the previous Green handoff",
            );
          if (decision.action === DECISION_ACTIONS.RETHINK) {
            const item = context.project.find(context.repo, number);
            if (
              item.status !== context.config.statuses.inProgress &&
              !(await orchestrator.availableStorySlots(item))
            )
              throw new Error("Redesign is waiting for In Progress capacity");
            await context.project.move(item, context.config.statuses.inProgress);
          }
        }
        // The accepted Red and its IDs outlive the cycle, so a test-free correction can close with Green.
        state.tdd = {
          ...createHandoff({
            issue: number,
            branch,
            head,
            baseline: head,
            acceptanceDigest: state.triagedDigest,
            cycle: tdd.cycle + 1,
          }),
          expectedFailures: tdd.expectedFailures,
          acceptedRed: acceptedRedOf(tdd),
        };
        state.fixPR = prNumber;
        delete state.refusedGreen;
      } else {
        if (testFree && (!tdd.acceptedRed || !tdd.expectedFailures?.length))
          throw new Error(
            "A correction cycle without an accepted earlier Red needs a Red; run verify --phase red",
          );
        // Authored edits to existing tests stay allowed; the accepted tests passing decides them.
        let editedTests = [];
        if (authoring) editedTests = assertAuthoredChanges(changedPaths, context.config);
        else
          assertRoleChanges(
            changedPaths.map((filename) => ({ filename })),
            tdd.owner,
            context.config,
          );
        const assertNoNewTestIds = () =>
          assertExistingTestEdits({
            root: process.cwd(),
            git: command,
            config: context.config,
            tests: editedTests,
            reference: tdd.head,
            head,
            trustedBase,
            remedy: testFree
              ? "run verify --phase red"
              : `return ownership to the tester with grait orchestrator handoff --issue ${number} --reason TEXT`,
          });
        if (task === ORCHESTRATOR_COMMANDS.HANDOFF) {
          if (testFree) {
            await assertNoNewTestIds();
            state.tdd = handOffCorrection({ ...tdd, head }, values[ORCHESTRATOR_OPTIONS.REASON]);
          } else state.tdd = returnToTester({ ...tdd, head }, values[ORCHESTRATOR_OPTIONS.REASON]);
        } else {
          const phase = testFree
            ? TDD_STAGES.GREEN
            : tdd.owner === ROLES.TESTER
              ? TDD_STAGES.RED
              : tdd.owner === ROLES.IMPLEMENTER
                ? TDD_STAGES.GREEN
                : null;
          if (!phase || values[ORCHESTRATOR_OPTIONS.PHASE] !== phase)
            throw new Error(
              phase === TDD_STAGES.RED
                ? "This tester-owned cycle needs a Red; run verify --phase red"
                : "Verification phase must match the current exclusive role owner",
            );
          if (phase === TDD_STAGES.GREEN) await assertNoNewTestIds();
          const expectedFile = phase === TDD_STAGES.RED && values[ORCHESTRATOR_OPTIONS.EXPECTED];
          const expectedFailures = expectedFile
            ? JSON.parse(await readFile(expectedFile, "utf8"))
            : phase === TDD_STAGES.GREEN
              ? tdd.expectedFailures
              : undefined;
          const runner = context.config.tdd.runner;
          const focused = runner.command.includes(TEST_FILES_PLACEHOLDER);
          const accepted = testFree
            ? tdd.acceptedRed
            : { baseline: tdd.baseline, redHead: phase === TDD_STAGES.RED ? head : tdd.redHead };
          const testFiles = focused
            ? (accepted.testFiles ??
              (await selectTestFiles({
                root: process.cwd(),
                baseline: accepted.baseline,
                redHead: accepted.redHead,
                config: context.config,
              })))
            : undefined;
          if (
            phase === TDD_STAGES.GREEN &&
            tdd.testFiles &&
            JSON.stringify(tdd.testFiles) !== JSON.stringify(testFiles)
          )
            throw new Error("Focused test selection changed since verified Red");
          const report = await verifyCommits({
            root: process.cwd(),
            issue: number,
            acceptanceDigest: tdd.acceptanceDigest,
            head,
            baseline: phase === TDD_STAGES.RED ? tdd.baseline : accepted.redHead,
            phase,
            expectedFailures,
            // Green also runs the tests a default-branch merge brought in since the accepted Red.
            inheritedTestFiles:
              focused && phase === TDD_STAGES.GREEN
                ? await changedTestFiles({
                    root: process.cwd(),
                    baseline: accepted.redHead,
                    head,
                    config: context.config,
                  })
                : [],
            runner,
            testFiles,
          });
          state.tdd = testFree
            ? completeTestFreeCorrection({ ...tdd, head }, report)
            : phase === TDD_STAGES.RED
              ? handoffToImplementer({ ...tdd, head }, report, expectedFailures)
              : completeImplementation({ ...tdd, head }, report);
          if (phase === TDD_STAGES.GREEN && state.fixPR) {
            const { state: reviewState } = await orchestrator.ledger.load(state.fixPR);
            reviewState.completedFixHeads ||= [];
            if (!reviewState.completedFixHeads.includes(head)) {
              reviewState.fixAttempts = (reviewState.fixAttempts || 0) + 1;
              reviewState.completedFixHeads.push(head);
            }
            await orchestrator.ledger.save(state.fixPR);
            delete state.fixPR;
          }
          result = { ...state.tdd, report };
        }
      }
      await orchestrator.ledger.save(number);
      result ||= state.tdd;
    } else if (task === ORCHESTRATOR_COMMANDS.READY_PR) {
      const pr = await context.api.request(`repos/${context.repo}/pulls/${number}`);
      const match = (pr.body || "").match(/\bCloses #([1-9]\d*)\b/i);
      if (!match) throw new Error("PR must link its claimed issue with Closes #N");
      await orchestrator.claim(Number(match[1]));
      const { state } = await orchestrator.ledger.load(Number(match[1]));
      if (state.triage?.tdd?.required !== false && !hasCurrentGreen(state, pr.head.sha))
        throw new Error("Independent Green evidence for this exact PR head is required");
      if (pr.draft)
        await context.api.graphql(
          "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id } } }",
          { id: pr.node_id },
        );
      result = await orchestrator.sync(number);
    } else if ([ORCHESTRATOR_COMMANDS.WORKTREE, ORCHESTRATOR_COMMANDS.WORKER].includes(task)) {
      const worker = task === ORCHESTRATOR_COMMANDS.WORKER;
      const role = values[ORCHESTRATOR_OPTIONS.ROLE];
      if (worker && !WORKER_ROLES.includes(role)) throw new Error("Choose test, implement, or fix");
      const { claim, issue } = worker
        ? await orchestrator.claim(number, { includeIssue: true })
        : { claim: await orchestrator.claim(number) };
      const { state } = await orchestrator.ledger.load(number);
      if (state.tdd || state.triage?.tdd?.required !== false) {
        assertApplicationRunner(context.config.tdd?.runner);
        assertTddWriteScopes(context.config);
      }
      const common = resolve(
        (
          await command("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"])
        ).stdout.trim(),
      );
      const path = join(
        dirname(common),
        "..",
        worktreesDirectory(context.repo),
        issueDirectory(number),
      );
      const worktrees = (await command("git", ["worktree", "list", "--porcelain"])).stdout;
      const existing = worktrees
        .split("\n\n")
        .find(
          (block) =>
            block.includes(`branch refs/heads/${claim.branch}\n`) ||
            block.endsWith(`branch refs/heads/${claim.branch}`),
        );
      let target = path;
      if (existing) target = existing.split("\n")[0].slice("worktree ".length);
      else {
        const localBranch = await command(
          "git",
          ["show-ref", "--verify", "--quiet", `refs/heads/${claim.branch}`],
          {
            allowFailure: true,
          },
        );
        if (![0, 1].includes(localBranch.code))
          throw new Error("Cannot verify the local issue branch");
        await mkdir(dirname(path), { recursive: true });
        if (localBranch.code === 0) {
          await command("git", ["worktree", "add", path, claim.branch]);
        } else {
          const repository = await context.api.request(`repos/${context.repo}`);
          await command(
            "git",
            ["fetch", repositoryCloneUrl(context.repo), repository.default_branch],
            { env: withoutCredentials() },
          );
          await command("git", ["worktree", "add", "-b", claim.branch, path, "FETCH_HEAD"]);
        }
      }
      result = {
        ...claim,
        worktree: target,
        head: (await command("git", ["rev-parse", "HEAD"], { cwd: target })).stdout.trim(),
      };
      if (!state.tdd && state.triage?.tdd?.required !== false) {
        if (
          (
            await command("git", ["status", "--porcelain", "--untracked-files=normal"], {
              cwd: target,
            })
          ).stdout.trim()
        )
          throw new Error("Commit the previous owner's changes before starting a tester handoff");
        const handoff = createHandoff({
          issue: number,
          branch: claim.branch,
          head: result.head,
          baseline: state.scopeRecoveryBaseline ?? result.head,
          acceptanceDigest: claim.digest,
        });
        if (
          handoff.baseline !== result.head &&
          (
            await command("git", ["merge-base", "--is-ancestor", handoff.baseline, result.head], {
              cwd: target,
              allowFailure: true,
            })
          ).code !== 0
        )
          throw new Error("Reconcile the issue branch with the recovered test baseline");
        state.tdd = handoff;
        delete state.scopeRecoveryBaseline;
        await orchestrator.ledger.save(number);
      }
      if (worker) {
        const assignment = { ...result, repo: context.repo, role };
        await assertWorkerCheckout(assignment);
        launch = {
          assignment,
          config: context.config,
          issue,
          state,
          skill: roleSkillPath(context.config.engine, role),
        };
      }
    } else result = await orchestrator[task](number);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await context.store.release();
  }
  if (launch) {
    await withWorkerHandoff(launch, async (prompt) => {
      await requireSubscription(context.config.engine);
      const profile = resolveRoleProfile(
        context.config,
        context.config.engine,
        values[ORCHESTRATOR_OPTIONS.ROLE],
      );
      await assertWorkerCheckout(launch.assignment);
      const args = harnessArguments(context.config.engine, {
        prompt,
        role: values[ORCHESTRATOR_OPTIONS.ROLE],
        profile,
      });
      await command(context.config.engine, args, {
        cwd: launch.assignment.worktree,
        interactive: true,
        env: {
          ...withoutCredentials(),
          ...(context.config.engine === HARNESS.COPILOT
            ? { COPILOT_SUBAGENT_MAX_CONCURRENT: String(context.config.maxConcurrentWorkers) }
            : {}),
        },
      });
    });
  }
}

if (!bundledRuntime && isEntrypoint(import.meta.url))
  orchestratorMain().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
