import { isEntrypoint } from "./lib/entrypoint.mjs";
import { bundledRuntime } from "./lib/runtime-resources.mjs";
import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { localContext } from "./lib/local-context.mjs";
import { hasCurrentGreen, LocalOrchestrator } from "./lib/orchestrator.mjs";
import { command, withoutCredentials } from "./lib/setup-process.mjs";
import { conventionalTitle } from "./lib/policy.mjs";
import { gateCliFreshness } from "./lib/freshness.mjs";
import { assertRoleChanges } from "./lib/tdd.mjs";
import { readReplyRequest } from "./lib/thread-reply.mjs";
import {
  CLI_COMMANDS,
  CLI_OPTIONS,
  GITHUB_COMMANDS,
  NO_CREDENTIAL_HELPERS,
  REPOSITORY_FILES,
  ROLES,
  TOKEN_CREDENTIAL_HELPER,
} from "./lib/constants.mjs";
import { repositoryCloneUrl } from "./lib/naming.mjs";

/** Command-line options that only `github` accepts. */
const GITHUB_OPTIONS = Object.freeze({
  DRAFT: "draft",
  TITLE: "title",
});

/**
 * Requires independent Green evidence for the exact current head before publishing.
 * @param {object} state - Accepted issue ledger state.
 * @param {string} head - Exact commit SHA to publish.
 * @param {string} operation - Publication operation being authorized.
 * @returns {void} Throws when exact-head Green evidence is missing.
 */
function requireGreen(state, head, operation) {
  if (!hasCurrentGreen(state, head))
    throw new Error(`Independent Green evidence for this exact ${operation} head is required`);
}

/**
 * Runs the GitHub operations CLI workflow.
 * @returns {Promise<void>} Resolves after the selected GitHub operation completes.
 */
export async function githubMain() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean" },
      [GITHUB_OPTIONS.DRAFT]: { type: "boolean" },
      [CLI_OPTIONS.ISSUE]: { type: "string" },
      [CLI_OPTIONS.PR]: { type: "string" },
      [CLI_OPTIONS.COMMENT]: { type: "string" },
      [GITHUB_OPTIONS.TITLE]: { type: "string" },
      [CLI_OPTIONS.BODY_FILE]: { type: "string" },
    },
  });
  const task = positionals[0];
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      "Publish claimed issue branches and PRs:\n  grait github push --issue N\n  grait github pr --issue N --title 'feat: ...' --body-file PATH [--draft]\n  grait github checks --pr N\n  grait github reply --pr N --comment ID --body-file PATH\nThe writer App publishes PRs and ordinary pushes. GRAIT source workflow pushes require independent Green and a workflow-capable GH_TOKEN.\nPRs are normal by default and require independent Green for the exact head or an accepted triage TDD exemption. Use --draft only when the user explicitly requests work in progress or early feedback.\nReview waits for required CI on the exact PR head. Reviews use grait orchestrator review. Merge and release are human-only.",
    );
    return;
  }
  const reply = task === GITHUB_COMMANDS.REPLY ? await readReplyRequest(values) : undefined;
  const target = reply
    ? String(reply.pr)
    : task === GITHUB_COMMANDS.CHECKS
      ? values[CLI_OPTIONS.PR]
      : values[CLI_OPTIONS.ISSUE];
  if (
    !Object.values(GITHUB_COMMANDS).includes(task) ||
    !/^[1-9]\d*$/.test(target || "") ||
    !Number.isSafeInteger(Number(target))
  )
    throw new Error("Choose push or pr with --issue N, or checks or reply with --pr N; use --help");
  await gateCliFreshness(`${CLI_COMMANDS.GITHUB} ${task}`, { git: command });
  const context = await localContext();
  try {
    const orchestrator = new LocalOrchestrator(context);
    if (task === GITHUB_COMMANDS.CHECKS) {
      console.log(JSON.stringify(await orchestrator.checks(Number(target)), null, 2));
      return;
    }
    if (reply) {
      console.log(JSON.stringify(await orchestrator.reply(reply), null, 2));
      return;
    }
    const claim = await orchestrator.claim(Number(target));
    const branch = (await command("git", ["branch", "--show-current"])).stdout.trim();
    if (branch !== claim.branch || (await command("git", ["status", "--porcelain"])).stdout.trim())
      throw new Error("Publish only committed changes from the claimed issue branch");
    const repository = await context.api.request(`repos/${context.repo}`);
    const head = (await command("git", ["rev-parse", "HEAD"])).stdout.trim();
    if (task === GITHUB_COMMANDS.PUSH) {
      const base = (
        await command("git", ["merge-base", head, `origin/${repository.default_branch}`])
      ).stdout.trim();
      const paths = (
        await command("git", ["diff", "--no-renames", "--name-only", "-z", base, head])
      ).stdout
        .split("\0")
        .filter(Boolean);
      if (!paths.length) throw new Error("No committed changes to publish");
      // Combined tester+implementer history is allowed; every file must still stay in
      // the repository write scope. Per-stage diffs are checked at handoff.
      for (const filename of paths) {
        try {
          assertRoleChanges([{ filename }], ROLES.TESTER, context.config);
        } catch {
          assertRoleChanges([{ filename }], ROLES.IMPLEMENTER, context.config);
        }
      }
      const sourceWorkflowPush =
        context.development &&
        paths.some((path) => path.startsWith(`${REPOSITORY_FILES.WORKFLOWS_DIRECTORY}/`));
      let token = context.api.token;
      if (sourceWorkflowPush) {
        const { state } = await orchestrator.ledger.load(claim.issue);
        requireGreen(state, head, "workflow push");
        token = process.env.GH_TOKEN;
        if (!token)
          throw new Error("Set GH_TOKEN with workflow write access to push GRAIT source workflows");
      }
      await command(
        "git",
        [
          ...NO_CREDENTIAL_HELPERS,
          ...TOKEN_CREDENTIAL_HELPER,
          "push",
          repositoryCloneUrl(context.repo),
          `${head}:refs/heads/${branch}`,
        ],
        {
          interactive: true,
          env: { ...withoutCredentials(), GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0" },
        },
      );
      console.log(`Pushed ${branch} using ${sourceWorkflowPush ? "GH_TOKEN" : "the writer App"}.`);
    } else {
      if (!conventionalTitle(values[GITHUB_OPTIONS.TITLE]) || !values[CLI_OPTIONS.BODY_FILE])
        throw new Error(
          "Provide a Conventional Commit --title and --body-file with validation evidence",
        );
      const body = await readFile(values[CLI_OPTIONS.BODY_FILE], "utf8");
      const remote = await context.api.request(`repos/${context.repo}/git/ref/heads/${branch}`);
      if (remote.object?.sha !== head)
        throw new Error("Push this exact commit before opening its PR");
      if (!values[GITHUB_OPTIONS.DRAFT]) {
        const { state } = await orchestrator.ledger.load(Number(values[CLI_OPTIONS.ISSUE]));
        if (state.triage?.tdd?.required !== false) requireGreen(state, head, "PR");
      }
      const pr = await context.api.request(`repos/${context.repo}/pulls`, {
        method: "POST",
        body: {
          title: values[GITHUB_OPTIONS.TITLE],
          body: `${body}\n\nCloses #${values[CLI_OPTIONS.ISSUE]}`,
          head: branch,
          base: repository.default_branch,
          draft: Boolean(values[GITHUB_OPTIONS.DRAFT]),
        },
      });
      console.log(pr.html_url);
    }
  } finally {
    await context.store.release();
  }
}
if (!bundledRuntime && isEntrypoint(import.meta.url))
  githubMain().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
