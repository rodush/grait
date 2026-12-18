import { runGitCommand, configureGitIdentity, commitFile } from "./git.mjs";
import { createScratchDirectory } from "./files.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { command } from "../../scripts/lib/setup-process.mjs";

import * as freshness from "../../scripts/lib/freshness.mjs";

export { freshness };

const sourceRoot = fileURLToPath(new URL("../..", import.meta.url));

export const repo = "acme/service";

export const remoteUrl = `https://github.com/${repo}.git`;

export const stateChanging = [
  "orchestrator claim",
  "orchestrator next",
  "orchestrator resume-review",
  "orchestrator review",
  "orchestrator ready-pr",
  "orchestrator sync",
  "github push",
  "github pr",
];

export const readOnly = ["orchestrator status", "github checks"];

export async function initRepository(directory) {
  runGitCommand(directory, "init", "--initial-branch=main");
  configureGitIdentity(directory, "Freshness Test");
}

/** Maps the GitHub URL of the repository to a local Git repository. */
export function createLocalRemoteRunner(root, remote) {
  return (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === remoteUrl ? remote : arg)),
      { cwd: root, ...options },
    );
}

export async function createBranchFixture(t) {
  const directory = await createScratchDirectory(t, "grait-freshness-");
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await initRepository(remote);
  const base = await commitFile(remote, "README.md", "base\n");
  runGitCommand(directory, "clone", "--quiet", remote, root);
  runGitCommand(root, "config", "user.name", "Freshness Test");
  runGitCommand(root, "config", "user.email", "freshness@example.test");
  runGitCommand(root, "config", "commit.gpgsign", "false");
  const run = createLocalRemoteRunner(root, remote);
  const check = () =>
    freshness.assertDefaultBranchCurrent({ root, repo, defaultBranch: "main", git: run });
  return { remote, root, base, check };
}

export function runCli(script, args, cwd) {
  const env = { ...process.env, HOME: cwd };
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "PROJECT_TOKEN"]) delete env[name];
  return spawnSync(process.execPath, [join(sourceRoot, "scripts", script), ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

export async function createAdopterFixture(t, pin) {
  const root = await createScratchDirectory(t, "grait-freshness-");
  await mkdir(join(root, ".grait"));
  await writeFile(join(root, ".grait/installation.json"), JSON.stringify(pin));
  return root;
}

export const sourceRemoteUrl = "https://github.com/rodush/grait.git";

/** Loads the gate from a copy of the source scripts inside its own Git repository. */
export async function copiedGate(t, origin) {
  const directory = await createScratchDirectory(t, "grait-freshness-");
  const remote = join(directory, "remote");
  const root = join(directory, "copy");
  await mkdir(remote);
  await mkdir(root);
  await initRepository(remote);
  await commitFile(remote, "package.json", JSON.stringify({ version: "99.0.0" }));
  await initRepository(root);
  await cp(join(sourceRoot, "scripts"), join(root, "scripts"), { recursive: true });
  await cp(join(sourceRoot, "package.json"), join(root, "package.json"));
  runGitCommand(root, "add", "--all");
  runGitCommand(root, "commit", "-m", "Copy scripts");
  if (origin) runGitCommand(root, "remote", "add", "origin", origin);
  const { gateCliFreshness } = await import(
    pathToFileURL(join(root, "scripts/lib/freshness.mjs")).href
  );
  // Keep the test offline: the source repository URL resolves to a local, newer remote.
  const run = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === sourceRemoteUrl ? remote : arg)),
      options,
    );
  const warnings = [];
  t.mock.method(console, "error", (...args) => warnings.push(args.join(" ")));
  const gate = (commandName) => gateCliFreshness(commandName, { root, git: run });
  return { gate, warnings };
}

export async function assertUngated(t, origin) {
  const { gate, warnings } = await copiedGate(t, origin);
  for (const commandName of stateChanging)
    await assert.doesNotReject(() => gate(commandName), commandName);
  for (const commandName of readOnly) await gate(commandName);
  assert.deepEqual(warnings, []);
}

export const sourceVersion = JSON.parse(
  await readFile(join(sourceRoot, "package.json"), "utf8"),
).version;

export const sourceManifest = (version, extra = {}) =>
  JSON.stringify({ type: "module", version, ...extra });

/**
 * Creates a rodush/grait-like remote and a checkout of it that runs its own copied scripts.
 * The source repository URL resolves to the local remote, so no test reaches the network.
 */
export async function createSourceCheckout(t) {
  const directory = await createScratchDirectory(t, "grait-freshness-");
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await initRepository(remote);
  await cp(join(sourceRoot, "scripts"), join(remote, "scripts"), { recursive: true });
  await writeFile(join(remote, "package.json"), sourceManifest(sourceVersion));
  await writeFile(
    join(remote, "workflow.config.json"),
    JSON.stringify({ controllerRepository: "rodush/grait" }),
  );
  runGitCommand(remote, "add", "--all");
  runGitCommand(remote, "commit", "-m", "Source main");
  runGitCommand(directory, "clone", "--quiet", remote, root);
  runGitCommand(root, "config", "user.name", "Freshness Test");
  runGitCommand(root, "config", "user.email", "freshness@example.test");
  runGitCommand(root, "config", "commit.gpgsign", "false");
  runGitCommand(root, "remote", "set-url", "origin", sourceRemoteUrl);
  const { gateCliFreshness } = await import(
    pathToFileURL(join(root, "scripts/lib/freshness.mjs")).href
  );
  const run = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === sourceRemoteUrl ? remote : arg)),
      options,
    );
  t.mock.method(console, "error", () => {});
  const gate = (commandName) => gateCliFreshness(commandName, { root, git: run });
  return { remote, root, gate };
}

/**
 * Creates a rodush/grait-like remote whose default branch advanced after a story branched off,
 * then checks out one revision of it as a depth-1 clone, as `actions/checkout` does in CI.
 * The gate's Git runner maps the source repository URL to the local remote and refuses every
 * non-local transport, so the gate can never consult the live repository.
 * @param {object} t - Test context.
 * @param {"merge"|"descendant"|"lacking"} shape - Which revision the shallow clone checks out:
 *   a PR merge commit whose first parent is the advanced tip, a story commit built on the
 *   advanced tip, or a story commit that lacks the advanced tip.
 * @param {{version?: string, failDeepening?: boolean}} [options] - A package version committed on
 *   the checked-out revision, and whether every history-deepening fetch fails as a transient
 *   network error would.
 */
export async function createShallowSourceClone(t, shape, { version, failDeepening = false } = {}) {
  const directory = await createScratchDirectory(t, "grait-freshness-");
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await initRepository(remote);
  await cp(join(sourceRoot, "scripts"), join(remote, "scripts"), { recursive: true });
  await writeFile(join(remote, "package.json"), sourceManifest(sourceVersion));
  await writeFile(
    join(remote, "workflow.config.json"),
    JSON.stringify({ controllerRepository: "rodush/grait" }),
  );
  runGitCommand(remote, "add", "--all");
  runGitCommand(remote, "commit", "-m", "Source main");
  runGitCommand(remote, "switch", "--quiet", "-c", "story");
  await commitFile(remote, "docs/story.md", "story work\n");
  runGitCommand(remote, "switch", "--quiet", "main");
  await commitFile(remote, "docs/main-1.md", "main moved\n");
  const tip = await commitFile(remote, "docs/main-2.md", "main moved again\n");
  let checkout;
  if (shape === "merge") {
    runGitCommand(remote, "switch", "--quiet", "-c", "pull/1/merge");
    runGitCommand(remote, "merge", "--quiet", "--no-ff", "--no-edit", "story");
    checkout = "pull/1/merge";
  } else if (shape === "descendant") {
    runGitCommand(remote, "switch", "--quiet", "-c", "rebased-story");
    await commitFile(remote, "docs/story.md", "story work\n");
    await commitFile(remote, "docs/more.md", "more story work\n");
    checkout = "rebased-story";
  } else checkout = "story";
  if (version) {
    runGitCommand(remote, "switch", "--quiet", checkout);
    await commitFile(remote, "package.json", sourceManifest(version));
  }
  runGitCommand(remote, "switch", "--quiet", "main");
  const head = runGitCommand(remote, "rev-parse", checkout);
  const fileUrl = pathToFileURL(remote).href;
  runGitCommand(directory, "clone", "--quiet", "--depth", "1", "--branch", checkout, fileUrl, root);
  assert.equal(runGitCommand(root, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(runGitCommand(root, "rev-parse", "HEAD"), head);
  runGitCommand(root, "remote", "set-url", "origin", sourceRemoteUrl);
  const { gateCliFreshness } = await import(
    pathToFileURL(join(root, "scripts/lib/freshness.mjs")).href
  );
  const calls = [];
  const run = (program, args, options = {}) => {
    calls.push({ program, args: [...args], env: options.env });
    if (failDeepening && isDeepeningFetch(args)) {
      if (options.allowFailure)
        return Promise.resolve({ stdout: "", stderr: "simulated network failure", code: 128 });
      return Promise.reject(new Error("git command failed (exit 128): simulated network failure"));
    }
    return command(
      program,
      args.map((arg) => (arg === sourceRemoteUrl ? remote : arg)),
      { ...options, env: { ...(options.env || process.env), GIT_ALLOW_PROTOCOL: "file" } },
    );
  };
  t.mock.method(console, "error", () => {});
  const gate = (commandName) => gateCliFreshness(commandName, { root, git: run });
  return { root, head, tip, gate, calls };
}

const DEEPENING_FETCH_OPTION = /^--(?:unshallow|deepen|depth|shallow-since|shallow-exclude)\b/;

/** Detects a Git fetch that deepens or unshallows the history of a shallow checkout. */
export function isDeepeningFetch(args) {
  return args.includes("fetch") && args.some((arg) => DEEPENING_FETCH_OPTION.test(arg));
}

/** Asserts that every fetch the gate ran disabled credential helpers and carried no token. */
export function assertCredentialFreeFetches(calls) {
  const fetches = calls.filter(({ args }) => args.includes("fetch"));
  assert.ok(fetches.length > 0, "the gate fetched the source default branch");
  for (const { args, env } of fetches) {
    const helper = args.indexOf("credential.helper=");
    assert.ok(helper > 0 && args[helper - 1] === "-c", `credential helpers disabled: ${args}`);
    assert.ok(helper < args.indexOf("fetch"), `credential helpers disabled: ${args}`);
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"])
      assert.equal(env?.[name], undefined, `${name} is not exposed: ${args}`);
  }
}

/** Returns the diagnostics the gate printed through the mocked console.error. */
export const printedWarnings = () =>
  console.error.mock.calls.map(({ arguments: [message] }) => `${message}`);

/** Loads the gate as a packaged runtime outside any checkout, aimed at the given target repository. */
export async function packagedGate(t, targetRepository) {
  const directory = await createScratchDirectory(t, "grait-freshness-");
  const remote = join(directory, "remote");
  const root = join(directory, "target");
  const installed = join(directory, "package");
  await mkdir(remote);
  await mkdir(root);
  await initRepository(remote);
  await commitFile(
    remote,
    "package.json",
    sourceManifest("99.0.0", { graitMinCliVersion: "99.0.0" }),
  );
  await initRepository(root);
  await commitFile(
    root,
    "workflow.config.json",
    JSON.stringify({ controllerRepository: targetRepository }),
  );
  runGitCommand(root, "remote", "add", "origin", `https://github.com/${targetRepository}.git`);
  await cp(join(sourceRoot, "scripts"), join(installed, "dist"), { recursive: true });
  for (const path of ["package.json", "dist/package.json"])
    await writeFile(join(installed, path), sourceManifest(sourceVersion));
  globalThis.GRAIT_BUNDLED = true;
  let gateCliFreshness;
  try {
    ({ gateCliFreshness } = await import(
      pathToFileURL(join(installed, "dist/lib/freshness.mjs")).href
    ));
  } finally {
    delete globalThis.GRAIT_BUNDLED;
  }
  const run = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === sourceRemoteUrl ? remote : arg)),
      options,
    );
  const warnings = [];
  t.mock.method(console, "error", (...args) => warnings.push(args.join(" ")));
  const gate = (commandName) => gateCliFreshness(commandName, { root, git: run });
  return { gate, warnings };
}

// `next` runs against a real checkout; only the GitHub context, ledger, and freshness gate are substituted.
const nextKey = "grait.freshness.next-context";

async function loadNextCommand() {
  const cli = pathToFileURL(join(sourceRoot, "scripts/orchestrator.mjs"));
  const library = (name) => pathToFileURL(join(sourceRoot, "scripts/lib", name)).href;
  const stubs = {
    "./lib/local-context.mjs": `export const localContext = async () => globalThis[Symbol.for("${nextKey}")].context;`,
    "./lib/freshness.mjs": `export * from ${JSON.stringify(library("freshness.mjs"))};
export const gateCliFreshness = async () => {};`,
    "./lib/orchestrator.mjs": `export { hasCurrentGreen } from ${JSON.stringify(library("orchestrator.mjs"))};
export class LocalOrchestrator {
  constructor() { return globalThis[Symbol.for("${nextKey}")].orchestrator; }
}`,
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === cli.href && Object.hasOwn(stubs, specifier))
        return {
          shortCircuit: true,
          url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
        };
      return nextResolve(specifier, context);
    },
  });
  try {
    return (await import(cli)).orchestratorMain;
  } finally {
    hook.deregister();
  }
}

export async function nextRefusal(t, shape) {
  const directory = await createScratchDirectory(t, "grait-freshness-");
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  const branch = "agent/issue-1";
  await mkdir(remote);
  await initRepository(remote);
  runGitCommand(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  const base = await commitFile(remote, "README.md", "base\n");
  runGitCommand(remote, "switch", "--quiet", "-c", branch);
  const green = await commitFile(remote, "green.md", "green\n");
  runGitCommand(directory, "clone", "--quiet", "--branch", branch, remote, root);
  // Every fetch of the repository URL or of origin stays on disk.
  runGitCommand(root, "remote", "set-url", "origin", remoteUrl);
  runGitCommand(root, "config", `url.${remote}.insteadOf`, remoteUrl);
  let localHead = green;
  if (shape === "unpushed") {
    runGitCommand(root, "config", "user.name", "Freshness Test");
    runGitCommand(root, "config", "user.email", "freshness@example.test");
    runGitCommand(root, "config", "commit.gpgsign", "false");
    localHead = await commitFile(root, "local.md", "not pushed\n");
  } else if (shape === "update-branch") {
    runGitCommand(remote, "switch", "--quiet", "main");
    await commitFile(remote, "main.md", "main moved\n");
    runGitCommand(remote, "switch", "--quiet", branch);
    runGitCommand(remote, "merge", "--quiet", "--no-edit", "main");
  } else {
    runGitCommand(remote, "reset", "--quiet", "--hard", base);
    await commitFile(remote, "rewritten.md", "rewritten\n");
  }
  const remoteHead = runGitCommand(remote, "rev-parse", "HEAD");
  runGitCommand(remote, "update-ref", "refs/pull/7/head", remoteHead);
  const state = {
    tdd: { issue: 1, branch, head: green, phase: "review", owner: null, evidence: ["green"] },
  };
  const saved = [];
  const workflowConfig = JSON.parse(
    await readFile(join(sourceRoot, "workflow.config.json"), "utf8"),
  );
  globalThis[Symbol.for(nextKey)] = {
    orchestrator: {
      claim: async () => ({ issue: 1, branch }),
      ledger: {
        load: async (number) => ({ state: number === 1 ? state : {} }),
        save: async (number) => saved.push(number),
      },
      githubReviewAllowsFix: async () => false,
    },
    context: {
      repo,
      config: {
        ...workflowConfig,
        allowedWritePaths: ["tests/**", "src/**"],
        protectedPaths: [],
        tdd: {
          ...workflowConfig.tdd,
          testPaths: undefined,
          testPatterns: ["tests/*.test.mjs"],
          implementationPaths: ["src/**"],
          runner: { command: [process.execPath, "{nodeAdapter}", "{testFiles}"] },
        },
      },
      api: {
        token: "synthetic-writer-token",
        async request(path) {
          if (path === `repos/${repo}`) return { full_name: repo, default_branch: "main" };
          assert.equal(path, `repos/${repo}/pulls/7`);
          return {
            number: 7,
            body: "Closes #1",
            head: { sha: remoteHead, ref: branch, repo: { full_name: repo } },
          };
        },
      },
      store: { release() {} },
    },
  };
  const orchestratorMain = await loadNextCommand();
  const cwd = process.cwd();
  const argv = process.argv;
  process.chdir(root);
  process.argv = [process.execPath, "orchestrator.mjs", "next", "--issue", "1", "--pr", "7"];
  let message;
  try {
    message = await orchestratorMain().then(
      () => "",
      (error) => error.message,
    );
  } finally {
    process.argv = argv;
    process.chdir(cwd);
    delete globalThis[Symbol.for(nextKey)];
  }
  assert.ok(message, "next must refuse");
  assert.equal(runGitCommand(root, "rev-parse", "HEAD"), localHead);
  assert.equal(state.tdd.head, green);
  assert.deepEqual(saved, []);
  return { message, green };
}
