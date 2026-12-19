import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sourceRoot, repo, createOrchestratorFixture } from "./local-orchestrator.mjs";

const testFile = "tests/outcome.test.mjs";
const contextKey = "grait.tdd-cli.test-context";
const cli = pathToFileURL(resolve(sourceRoot, "scripts/orchestrator.mjs"));
const branch = "agent/issue-1";

let orchestratorMain;

/** Loads the orchestrator CLI once, substituting the in-memory GitHub context for the live one. */
async function loadOrchestratorMain() {
  if (orchestratorMain) return orchestratorMain;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === cli.href && specifier === "./lib/local-context.mjs") {
        const source = `export const localContext = async () => globalThis[Symbol.for("${contextKey}")];`;
        return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
      }
      return nextResolve(specifier, context);
    },
  });
  ({ orchestratorMain } = await import(cli));
  hook.deregister();
  return orchestratorMain;
}

/** Source of a one-test acceptance file asserting the outcome module's exported value. */
export function outcomeTestSource(name, expectedOutcome) {
  return `import { strictEqual } from "node:assert";
import test from "node:test";
import { outcome } from "../outcome.mjs";
test(${JSON.stringify(name)}, () => strictEqual(outcome, ${expectedOutcome}));
`;
}

/**
 * Builds a real Git checkout on the issue branch with a local stand-in for the GitHub remote,
 * and drives the real orchestrator CLI against it. Tests run sequentially in one process.
 * @param {object} t Node test context used for cleanup.
 * @returns {Promise<object>} Fixture with Git, CLI, ledger, and comment helpers.
 */
export async function createTddCliFixture(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "grait-tdd-cli-")));
  const origin = join(cwd, "..", `${cwd.split("/").at(-1)}-origin.git`);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", origin]);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Verification Test");
  git("config", "user.email", "verification@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", `url.${origin}.insteadOf`, `https://github.com/${repo}.git`);
  git("remote", "add", "origin", `https://github.com/${repo}.git`);

  const store = { release() {} };
  const f = createOrchestratorFixture({ store });
  Object.assign(f.config, {
    allowedWritePaths: ["tests/**", "outcome.mjs"],
    protectedPaths: [],
    tdd: {
      ...f.config.tdd,
      testPatterns: ["tests/*.test.mjs"],
      implementationPaths: ["outcome.mjs"],
      runner: { command: [process.execPath, "{nodeAdapter}", "{testFiles}"] },
    },
  });
  const expectedPath = join(cwd, ".git", "expected.json");

  async function commit(files, message) {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(resolve(cwd, path, ".."), { recursive: true });
      await writeFile(join(cwd, path), content);
    }
    git("add", "--all");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  }
  // The fixture's own controller keeps the CLI freshness gate off the source repository.
  await commit(
    {
      "outcome.mjs": "export const outcome = 1;\n",
      "workflow.config.json": JSON.stringify({ controllerRepository: repo }),
    },
    "baseline",
  );
  git("push", "--quiet", "origin", "main");
  git("switch", "--quiet", "-c", branch);

  globalThis[Symbol.for(contextKey)] = { ...f, repo, writerId: 10101, reviewerId: 10102, store };
  const main = await loadOrchestratorMain();
  const initialCwd = process.cwd();
  const initialArgv = process.argv;
  const initialAllowedProtocols = process.env.GIT_ALLOW_PROTOCOL;
  const output = t.mock.method(console, "log", () => {});
  // Refuse every non-local Git transport: the CLI must never consult a live remote.
  process.env.GIT_ALLOW_PROTOCOL = "file";
  process.chdir(cwd);
  t.after(async () => {
    output.mock.restore();
    process.argv = initialArgv;
    process.chdir(initialCwd);
    if (initialAllowedProtocols === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = initialAllowedProtocols;
    delete globalThis[Symbol.for(contextKey)];
    await rm(cwd, { recursive: true, force: true });
    await rm(origin, { recursive: true, force: true });
  });

  await f.orchestrator.ready(1, f.assessment());
  await f.orchestrator.claim(1);

  const fixture = {
    f,
    git,
    cwd,
    testFile,
    commit,
    /** Runs one orchestrator CLI command for issue 1; rejects with the CLI's error. */
    async run(...args) {
      process.argv = [process.execPath, fileURLToPath(cli), ...args, "--issue", "1"];
      await main();
    },
    /** Commits the acceptance test and records its ID as the expected failure list file. */
    async commitTest(name, expectedOutcome) {
      const sha = await commit({ [testFile]: outcomeTestSource(name, expectedOutcome) }, name);
      await writeFile(expectedPath, JSON.stringify([`${testFile}::${name}`]));
      return sha;
    },
    testId: (name) => `${testFile}::${name}`,
    expectedPath,
    async redWithExpected() {
      await fixture.run("verify", "--phase", "red", "--expected", expectedPath);
    },
    async ledger() {
      return (await f.newOrchestrator().ledger.load(1)).state;
    },
    /** Adds an issue comment, as a person would write it on the ticket. */
    declare(login, body) {
      const comment = {
        id: 900 + (f.comments.get(1) || []).length,
        user: { login, type: "User" },
        body,
      };
      f.comments.set(1, [...(f.comments.get(1) || []), comment]);
    },
  };
  await fixture.run("worktree");
  return fixture;
}
