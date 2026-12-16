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
  createHandoff,
  assertRoleChanges,
  assertTddWriteScopes,
  handoffToImplementer,
  completeImplementation,
  returnToTester,
} from "./lib/tdd.mjs";
import { gateCliFreshness, missingGreenMessage } from "./lib/freshness.mjs";
import { reviewGit } from "./lib/review-recovery.mjs";
import { assertApplicationRunner, selectTestFiles, verifyCommits } from "./lib/verification.mjs";
import { GITHUB_URL, HARNESS, ORCHESTRATOR_COMMANDS, ROLES, TDD_STAGES } from "./lib/constants.mjs";

/** CLI task that publishes an exact-head review through the reviewer App. */
const REVIEW_TASK = "review";

/** CLI task that starts a review-driven or CI-recovery correction. */
const NEXT_TASK = "next";

/**
 * Resolves the canonical path for the requested skill.
 * @param {string} engine Native harness identifier.
 * @param {string} role Workflow role.
 * @returns {string} Repository-relative skill file path.
 */
function skillPath(engine, role) {
  const directory = {
    codex: ".agents/skills",
    claude: ".claude/skills",
    copilot: ".github/skills",
  }[engine];
  return `${directory}/grait-${role}/SKILL.md`;
}

/**
 * Runs the local orchestrator CLI workflow.
 * @returns {Promise<void>} Resolves after the selected workflow command completes.
 */
export async function orchestratorMain() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      issue: { type: "string" },
      pr: { type: "string" },
      file: { type: "string" },
      role: { type: "string" },
      phase: { type: "string" },
      expected: { type: "string" },
      reason: { type: "string" },
      "setup-review": { type: "boolean" },
      ci: { type: "boolean" },
      "release-assignment": { type: "string" },
    },
  });
  const task = positionals[0] || "start";
  if (values.help) {
    console.log(
      "Local GRAIT orchestrator\n\nstart                         Launch the native subscription-backed harness\nready --issue N --file JSON    Accept current triage against native blockers\nrescope --issue N --file JSON  Accept changed scope for an In Progress claim\nclaim --issue N                Reserve one of five Project story slots\nworktree --issue N             Prepare/reuse the claimed issue branch\nworker --issue N --role test|implement|fix  Launch a native session at that worktree\nverify --issue N --phase red|green [--expected FILE]  Verify committed snapshots and hand off\nhandoff --issue N --reason TEXT   Return test ownership for a correction\nnext --issue N --pr N [--ci]   Start a review-driven fix or recover from required CI failure\nready-pr --pr N                Mark the exact Green head ready for review\nresume-review --pr N [--release-assignment ID]  Refresh stale Green and reserve a review\nreview --pr N --file JSON      Publish exact-head review using the reviewer App\nsync --pr N                   Update Project status; Done requires a merged PR\nstatus                        Show the Project queue\n\nUse one orchestrator host per Project. See docs/operations.md.",
    );
    return;
  }
  if (
    ![
      "start",
      "ready",
      "rescope",
      "claim",
      "worktree",
      "worker",
      "verify",
      "handoff",
      NEXT_TASK,
      "ready-pr",
      REVIEW_TASK,
      ORCHESTRATOR_COMMANDS.RESUME_REVIEW,
      "sync",
      "status",
    ].includes(task)
  )
    throw new Error("Unknown orchestrator operation; use --help");
  if (values.ci && (task !== NEXT_TASK || !values.issue))
    throw new Error("Use --ci only with next --issue N --pr N");
  if (values["release-assignment"] !== undefined && task !== ORCHESTRATOR_COMMANDS.RESUME_REVIEW)
    throw new Error("Use --release-assignment only with resume-review --pr N");
  if (task === "start") {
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
        role: "orchestrator",
        profile: resolveRoleProfile(config, config.engine, "orchestrator"),
        prompt: `Apply the grait-orchestrator skill at ${skillPath(config.engine, "orchestrator")}. Manage this repository's Project queue and delegate specialist sub-agents locally in assigned worktrees. Resume existing claims and prioritize Review. Select and claim eligible Ready stories independently while Project and worker capacity permit. Honor the claim command's admission checks. Use the native subscription login. Check pause state before each stage. Humans merge and release.`,
      }),
      { interactive: true, env },
    );
    return;
  }
  const number = Number(values.issue || values.pr);
  if (
    task !== "status" &&
    (!/^[1-9]\d*$/.test(values.issue || values.pr || "") || !Number.isSafeInteger(number))
  )
    throw new Error("Provide a positive --issue or --pr number");
  if (values["setup-review"] && task !== REVIEW_TASK)
    throw new Error(
      "--setup-review only publishes an operator-authorized setup review; it cannot start agent work",
    );
  if (task === "rescope" && (!values.issue || values.pr || !values.file))
    throw new Error("Use rescope --issue N --file with the current ready triage JSON");
  if (task === ORCHESTRATOR_COMMANDS.RESUME_REVIEW && (!values.pr || values.issue))
    throw new Error("Use resume-review --pr N");
  await gateCliFreshness(`orchestrator ${task}`, { git: command });
  const review =
    task === REVIEW_TASK && values.file
      ? JSON.parse(await readFile(values.file, "utf8"))
      : undefined;
  const context = await localContext({
    trustedConfig: task === ORCHESTRATOR_COMMANDS.RESUME_REVIEW || review?.assignment !== undefined,
    reviewer: task === REVIEW_TASK,
    setupReview: values["setup-review"],
  });
  let launch;
  try {
    const orchestrator = new LocalOrchestrator(context);
    let result;
    if (task === "status") {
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
        values["release-assignment"] === undefined
          ? await orchestrator.resumeReview(number)
          : await orchestrator.releaseReview(number, values["release-assignment"]);
    } else if (["ready", "rescope", REVIEW_TASK].includes(task)) {
      if (!values.file) throw new Error("Provide --file with the triage assessment or review JSON");
      result = await orchestrator[task](
        number,
        task === REVIEW_TASK ? review : JSON.parse(await readFile(values.file, "utf8")),
      );
    } else if (["verify", "handoff", NEXT_TASK].includes(task)) {
      await orchestrator.claim(number);
      const { state } = await orchestrator.ledger.load(number);
      const tdd = state.tdd;
      if (!tdd) throw new Error("Prepare the claimed worktree before TDD handoffs");
      assertApplicationRunner(context.config.tdd?.runner);
      assertTddWriteScopes(context.config);
      const head = (await command("git", ["rev-parse", "HEAD"])).stdout.trim();
      const branch = (await command("git", ["branch", "--show-current"])).stdout.trim();
      if (branch !== tdd.branch || (await command("git", ["status", "--porcelain"])).stdout.trim())
        throw new Error("A handoff requires a clean committed issue branch");
      await command("git", ["merge-base", "--is-ancestor", tdd.head, head]);
      const paths = (
        await command("git", ["diff", "--no-renames", "--name-only", "-z", tdd.head, head])
      ).stdout
        .split("\0")
        .filter(Boolean)
        .map((filename) => ({
          filename,
        }));
      if (task === NEXT_TASK) {
        const prNumber = Number(values.pr);
        if (!/^[1-9]\d*$/.test(values.pr || "") || !Number.isSafeInteger(prNumber))
          throw new Error("Provide a positive --pr number for the correction");
        const pr = await context.api.request(`repos/${context.repo}/pulls/${prNumber}`);
        const fixContext = { prNumber, issue: number, branch, head };
        if (values.ci) {
          if (!hasCurrentGreen(state, head) || state.fixPR)
            throw new Error("CI correction requires the previous Green handoff at this exact head");
          await orchestrator.authorizeCiFix(pr, fixContext);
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
            (!["fix", "rethink"].includes(decision.action) &&
              !(await orchestrator.githubReviewAllowsFix(pr, fixContext, reviewState)))
          )
            throw new Error(
              "A new fix cycle needs an accepted current-head review and the previous Green handoff",
            );
          if (decision.action === "rethink") {
            const item = context.project.find(context.repo, number);
            if (
              item.status !== context.config.statuses.inProgress &&
              !(await orchestrator.availableStorySlots(item))
            )
              throw new Error("Redesign is waiting for In Progress capacity");
            await context.project.move(item, context.config.statuses.inProgress);
          }
        }
        state.tdd = createHandoff({
          issue: number,
          branch,
          head,
          baseline: head,
          acceptanceDigest: state.triagedDigest,
          cycle: tdd.cycle + 1,
        });
        state.fixPR = prNumber;
      } else {
        assertRoleChanges(paths, tdd.owner, context.config);
        if (task === "handoff") {
          state.tdd = returnToTester({ ...tdd, head }, values.reason);
        } else {
          const phase =
            tdd.owner === ROLES.TESTER
              ? TDD_STAGES.RED
              : tdd.owner === ROLES.IMPLEMENTER
                ? TDD_STAGES.GREEN
                : null;
          if (!phase || values.phase !== phase)
            throw new Error("Verification phase must match the current exclusive role owner");
          if (phase === TDD_STAGES.RED && !values.expected)
            throw new Error(
              "Provide --expected with the JSON array of named assertion-failing acceptance test IDs",
            );
          const expectedFailures =
            phase === TDD_STAGES.RED
              ? JSON.parse(await readFile(values.expected, "utf8"))
              : tdd.expectedFailures;
          const runner = context.config.tdd.runner;
          const testFiles = runner.command.includes("{testFiles}")
            ? await selectTestFiles({
                root: process.cwd(),
                baseline: tdd.baseline,
                redHead: phase === TDD_STAGES.RED ? head : tdd.redHead,
                config: context.config,
              })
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
            baseline: phase === TDD_STAGES.RED ? tdd.baseline : tdd.redHead,
            phase,
            expectedFailures,
            runner,
            testFiles,
          });
          state.tdd =
            phase === TDD_STAGES.RED
              ? handoffToImplementer({ ...tdd, head, expectedFailures }, report, expectedFailures)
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
    } else if (task === "ready-pr") {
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
    } else if (["worktree", "worker"].includes(task)) {
      const worker = task === "worker";
      const role = values.role;
      if (worker && !["test", "implement", "fix"].includes(role))
        throw new Error("Choose test, implement, or fix");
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
        `${context.repo.split("/")[1]}-worktrees`,
        `issue-${number}`,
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
            ["fetch", `${GITHUB_URL}/${context.repo}.git`, repository.default_branch],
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
          skill: skillPath(context.config.engine, role),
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
      const profile = resolveRoleProfile(context.config, context.config.engine, values.role);
      await assertWorkerCheckout(launch.assignment);
      const args = harnessArguments(context.config.engine, {
        prompt,
        role: values.role,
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
