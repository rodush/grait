import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { command } from "../scripts/lib/setup-process.mjs";

// A missing module or export must surface as an assertion failure, not as an import error.
const freshness = await import("../scripts/lib/freshness.mjs").catch(() => ({}));
const exported = (name) => {
  assert.equal(typeof freshness[name], "function", `scripts/lib/freshness.mjs exports ${name}`);
  return freshness[name];
};

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const repo = "acme/service";
const remoteUrl = `https://github.com/${repo}.git`;
const revisionA = "a".repeat(40);
const revisionB = "b".repeat(40);
const stateChanging = [
  "orchestrator claim",
  "orchestrator next",
  "orchestrator resume-review",
  "orchestrator review",
  "orchestrator ready-pr",
  "orchestrator sync",
  "github push",
  "github pr",
];
const readOnly = ["orchestrator status", "github checks"];
const instead = "npm run orchestrator --";

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-freshness-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function initRepository(directory) {
  git(directory, "init", "--initial-branch=main");
  git(directory, "config", "user.name", "Freshness Test");
  git(directory, "config", "user.email", "freshness@example.test");
  git(directory, "config", "commit.gpgsign", "false");
}

async function commitFile(directory, path, content) {
  await mkdir(dirname(join(directory, path)), { recursive: true });
  await writeFile(join(directory, path), content);
  git(directory, "add", "--", path);
  git(directory, "commit", "-m", `Update ${path}`);
  return git(directory, "rev-parse", "HEAD");
}

/** Maps the GitHub URL of the repository to a local Git repository. */
function localRemote(root, remote) {
  return (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === remoteUrl ? remote : arg)),
      { cwd: root, ...options },
    );
}

test("the CLI freshness check orders versions numerically and fails closed on unknown versions", () => {
  const required = { version: "0.10.0", revision: revisionA };
  for (const [running, fresh] of [
    [{ version: "0.4.0", revision: revisionA }, false],
    [{ version: "0.9.0", revision: revisionA }, false],
    [{ version: "0.10.0", revision: revisionA }, true],
    [{ version: "0.11.0", revision: revisionB }, true],
    [{ version: "1.0.0", revision: revisionB }, true],
    [{ version: "0.10.0", revision: revisionB }, false],
    [{ version: undefined, revision: revisionA }, false],
    [{ version: "", revision: revisionA }, false],
    [{ version: "not-a-version", revision: revisionA }, false],
    [{ version: "1.2", revision: revisionA }, false],
  ]) {
    assert.equal(
      exported("assessCliFreshness")({ running, required }).fresh,
      fresh,
      JSON.stringify(running),
    );
  }
  assert.equal(
    exported("assessCliFreshness")({
      running: { version: "0.10.0", revision: revisionB },
      required: { version: "0.10.0" },
    }).fresh,
    true,
    "A requirement without a revision compares versions only",
  );
  assert.equal(
    exported("assessCliFreshness")({
      running: { version: "0.10.0", revision: revisionA },
      required: { version: "unreadable", revision: revisionA },
    }).fresh,
    false,
    "An unreadable requirement is never assumed to be satisfied",
  );
});

test("state-changing commands refuse a stale or unknown CLI and name both versions and the replacement command", () => {
  const required = { version: "0.10.0", revision: revisionB };
  exported("enforceCliFreshness");
  for (const commandName of stateChanging) {
    for (const running of [
      { version: "0.4.0", revision: revisionA },
      { version: "0.10.0", revision: revisionA },
      { version: "unknown", revision: revisionA },
    ]) {
      assert.throws(
        () => exported("enforceCliFreshness")({ command: commandName, running, required, instead }),
        (error) => {
          const message = error.message;
          assert.ok(message.includes(running.version), `${commandName}: running version`);
          assert.ok(message.includes(running.revision), `${commandName}: running revision`);
          assert.ok(message.includes(required.version), `${commandName}: required version`);
          assert.ok(message.includes(required.revision), `${commandName}: required revision`);
          assert.ok(message.includes(instead), `${commandName}: replacement command`);
          return true;
        },
        commandName,
      );
    }
  }
});

test("state-changing commands proceed without a warning when the CLI is current", () => {
  const required = { version: "0.10.0", revision: revisionA };
  for (const commandName of stateChanging) {
    const result = exported("enforceCliFreshness")({
      command: commandName,
      running: { version: "0.10.0", revision: revisionA },
      required,
      instead,
    });
    assert.ok(!result?.warning, commandName);
  }
});

test("read-only commands warn about a stale CLI and continue", () => {
  const required = { version: "0.10.0", revision: revisionB };
  for (const commandName of readOnly) {
    for (const running of [
      { version: "0.4.0", revision: revisionA },
      { version: undefined, revision: revisionA },
    ]) {
      const result = exported("enforceCliFreshness")({
        command: commandName,
        running,
        required,
        instead,
      });
      assert.equal(typeof result.warning, "string", commandName);
      assert.ok(result.warning.includes(required.version), commandName);
      assert.ok(result.warning.includes(instead), commandName);
    }
    assert.ok(
      !exported("enforceCliFreshness")({
        command: commandName,
        running: { version: "0.10.0", revision: revisionB },
        required,
        instead,
      })?.warning,
      commandName,
    );
  }
});

test("the installation pin is read from .grait/installation.json", async (t) => {
  const root = await scratch(t);
  assert.equal(await exported("readInstallationPin")(root), null);
  await mkdir(join(root, ".grait"));
  await writeFile(
    join(root, ".grait/installation.json"),
    JSON.stringify({ version: "0.10.0", revision: revisionA, harness: "codex" }),
  );
  assert.deepEqual(await exported("readInstallationPin")(root), {
    version: "0.10.0",
    revision: revisionA,
  });
  await writeFile(join(root, ".grait/installation.json"), "{not json");
  await assert.rejects(() => exported("readInstallationPin")(root), /installation/i);
});

test("the trusted default-branch CLI is read from the remote without credentials", async (t) => {
  const directory = await scratch(t);
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await mkdir(root);
  await initRepository(remote);
  await initRepository(root);
  await commitFile(remote, "package.json", JSON.stringify({ name: "x", version: "0.9.0" }));
  const tip = await commitFile(
    remote,
    "package.json",
    JSON.stringify({ name: "x", version: "0.12.0" }),
  );
  const required = await exported("trustedDefaultBranchCli")({
    root,
    repo,
    defaultBranch: "main",
    git: localRemote(root, remote),
  });
  assert.equal(required.version, "0.12.0");
  assert.equal(required.revision, tip);
});

async function branchFixture(t) {
  const directory = await scratch(t);
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await initRepository(remote);
  const base = await commitFile(remote, "README.md", "base\n");
  git(directory, "clone", "--quiet", remote, root);
  git(root, "config", "user.name", "Freshness Test");
  git(root, "config", "user.email", "freshness@example.test");
  git(root, "config", "commit.gpgsign", "false");
  const run = localRemote(root, remote);
  const check = () =>
    exported("assertDefaultBranchCurrent")({ root, repo, defaultBranch: "main", git: run });
  return { remote, root, base, check };
}

test("a matching local default branch passes the freshness check", async (t) => {
  const f = await branchFixture(t);
  await assert.doesNotReject(f.check());
});

test("a local default branch behind the remote is refused with both SHAs and the update command", async (t) => {
  const f = await branchFixture(t);
  const ahead = await commitFile(f.remote, "docs.md", "new\n");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(f.base), "local SHA");
    assert.ok(error.message.includes(ahead), "remote SHA");
    assert.match(error.message, /\bgit (fetch|pull|merge)\b/);
    return true;
  });
});

test("a diverged local default branch is refused with both SHAs", async (t) => {
  const f = await branchFixture(t);
  const remoteTip = await commitFile(f.remote, "remote.md", "remote\n");
  const localTip = await commitFile(f.root, "local.md", "local\n");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(localTip), "local SHA");
    assert.ok(error.message.includes(remoteTip), "remote SHA");
    return true;
  });
});

test("stale-Green guidance names resume-review only when the recorded head is an ancestor", async (t) => {
  const f = await branchFixture(t);
  const recordedHead = await commitFile(f.root, "green.md", "green\n");
  const head = await commitFile(f.root, "later.md", "later\n");
  const run = localRemote(f.root, f.remote);
  const advanced = await exported("missingGreenMessage")({
    root: f.root,
    git: run,
    pr: 115,
    recordedHead,
    head,
  });
  assert.ok(advanced.includes("grait orchestrator resume-review --pr 115"));
  assert.ok(advanced.includes(recordedHead));

  git(f.root, "switch", "--quiet", "-c", "rewritten", f.base);
  const rewritten = await commitFile(f.root, "other.md", "other\n");
  for (const unrelated of [recordedHead, undefined, "c".repeat(40)]) {
    const message = await exported("missingGreenMessage")({
      root: f.root,
      git: run,
      pr: 115,
      recordedHead: unrelated,
      head: rewritten,
    });
    assert.match(message, /Current-head Green evidence is required/);
    assert.doesNotMatch(message, /resume-review/);
  }
});

function runCli(script, args, cwd) {
  const env = { ...process.env, HOME: cwd };
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "PROJECT_TOKEN"]) delete env[name];
  return spawnSync(process.execPath, [join(sourceRoot, "scripts", script), ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

async function adopter(t, pin) {
  const root = await scratch(t);
  await mkdir(join(root, ".grait"));
  await writeFile(join(root, ".grait/installation.json"), JSON.stringify(pin));
  return root;
}

test("state-changing CLI commands refuse an outdated CLI before reading configuration or calling GitHub", async (t) => {
  const root = await adopter(t, { version: "99.0.0", revision: revisionB });
  for (const [script, args] of [
    ["orchestrator.mjs", ["claim", "--issue", "1"]],
    ["orchestrator.mjs", ["sync", "--pr", "1"]],
    ["orchestrator.mjs", ["resume-review", "--pr", "1"]],
    ["github.mjs", ["push", "--issue", "1"]],
  ]) {
    const result = runCli(script, args, root);
    const label = `${script} ${args.join(" ")}`;
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, /99\.0\.0/, label);
    assert.ok(result.stderr.includes(revisionB), label);
    assert.doesNotMatch(result.stderr, /workflow\.config\.json/, label);
  }
});

test("read-only CLI commands warn about an outdated CLI and continue", async (t) => {
  const root = await adopter(t, { version: "99.0.0", revision: revisionB });
  for (const [script, args] of [
    ["orchestrator.mjs", ["status"]],
    ["github.mjs", ["checks", "--pr", "1"]],
  ]) {
    const result = runCli(script, args, root);
    const label = `${script} ${args.join(" ")}`;
    assert.match(result.stderr, /99\.0\.0/, `${label}: warning`);
    assert.match(result.stderr, /workflow\.config\.json/, `${label}: continued`);
  }
});

test("a current installation pin lets state-changing commands continue", async (t) => {
  const root = await adopter(t, { version: "0.0.1" });
  const result = runCli("orchestrator.mjs", ["claim", "--issue", "1"], root);
  assert.match(result.stderr, /workflow\.config\.json/);
  assert.doesNotMatch(result.stderr, /0\.0\.1/);
});

const sourceRemoteUrl = "https://github.com/rodush/grait.git";

/** Loads the gate from a copy of the source scripts inside its own Git repository. */
async function copiedGate(t, origin) {
  const directory = await scratch(t);
  const remote = join(directory, "remote");
  const root = join(directory, "copy");
  await mkdir(remote);
  await mkdir(root);
  await initRepository(remote);
  await commitFile(remote, "package.json", JSON.stringify({ version: "99.0.0" }));
  await initRepository(root);
  await cp(join(sourceRoot, "scripts"), join(root, "scripts"), { recursive: true });
  await cp(join(sourceRoot, "package.json"), join(root, "package.json"));
  git(root, "add", "--all");
  git(root, "commit", "-m", "Copy scripts");
  if (origin) git(root, "remote", "add", "origin", origin);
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

async function assertUngated(t, origin) {
  const { gate, warnings } = await copiedGate(t, origin);
  for (const commandName of stateChanging)
    await assert.doesNotReject(() => gate(commandName), commandName);
  for (const commandName of readOnly) await gate(commandName);
  assert.deepEqual(warnings, []);
}

test("source scripts copied into a Git repository without an origin are not freshness-gated", (t) =>
  assertUngated(t));

test("source scripts copied into a Git repository with an unrelated origin are not freshness-gated", (t) =>
  assertUngated(t, remoteUrl));

for (const [transport, origin] of [
  ["HTTPS", sourceRemoteUrl],
  ["SSH", "git@github.com:rodush/grait.git"],
]) {
  test(`source scripts in a checkout with the rodush/grait ${transport} origin stay freshness-gated`, async (t) => {
    const { gate, warnings } = await copiedGate(t, origin);
    for (const commandName of stateChanging)
      await assert.rejects(() => gate(commandName), /99\.0\.0/, commandName);
    for (const commandName of readOnly) await gate(commandName);
    assert.equal(warnings.length, readOnly.length);
    for (const warning of warnings) assert.match(warning, /99\.0\.0/);
  });
}

test("an unknown running revision at the required version is current", () => {
  const required = { version: "0.10.0", revision: revisionA };
  for (const revision of [undefined, ""]) {
    const running = { version: "0.10.0", revision };
    assert.equal(exported("assessCliFreshness")({ running, required }).fresh, true);
    for (const commandName of [...stateChanging, ...readOnly])
      assert.doesNotThrow(() => {
        const result = exported("enforceCliFreshness")({
          command: commandName,
          running,
          required,
          instead,
        });
        assert.ok(!result?.warning, commandName);
      }, commandName);
  }
});

test("an unknown running revision does not excuse an older version or a known revision mismatch", () => {
  const required = { version: "0.10.0", revision: revisionA };
  for (const running of [
    { version: "0.9.0" },
    { version: "0.9.0", revision: "" },
    { version: "0.10.0", revision: revisionB },
  ])
    assert.equal(
      exported("assessCliFreshness")({ running, required }).fresh,
      false,
      JSON.stringify(running),
    );
});

const sourceVersion = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8")).version;
const sourceManifest = (version, extra = {}) =>
  JSON.stringify({ type: "module", version, ...extra });

/**
 * Creates a rodush/grait-like remote and a checkout of it that runs its own copied scripts.
 * The source repository URL resolves to the local remote, so no test reaches the network.
 */
async function sourceCheckout(t) {
  const directory = await scratch(t);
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
  git(remote, "add", "--all");
  git(remote, "commit", "-m", "Source main");
  git(directory, "clone", "--quiet", remote, root);
  git(root, "config", "user.name", "Freshness Test");
  git(root, "config", "user.email", "freshness@example.test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "remote", "set-url", "origin", sourceRemoteUrl);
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

const storyCommands = ["github push", "github pr", "orchestrator next", "orchestrator review"];

test("a same-version story branch ahead of the source default branch passes the freshness gate", async (t) => {
  const f = await sourceCheckout(t);
  git(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  await commitFile(f.root, "docs/story.md", "story work\n");
  await commitFile(f.root, "docs/more.md", "more story work\n");
  for (const commandName of storyCommands)
    await assert.doesNotReject(() => f.gate(commandName), commandName);
});

test("a same-version story branch containing a merged source default-branch tip passes the freshness gate", async (t) => {
  const f = await sourceCheckout(t);
  git(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  await commitFile(f.root, "docs/story.md", "story work\n");
  await commitFile(f.remote, "docs/main.md", "main moved\n");
  git(f.root, "fetch", "--quiet", f.remote, "main");
  git(f.root, "merge", "--quiet", "--no-edit", "FETCH_HEAD");
  for (const commandName of storyCommands)
    await assert.doesNotReject(() => f.gate(commandName), commandName);
});

test("a source checkout equal to the default-branch tip passes the freshness gate", async (t) => {
  const f = await sourceCheckout(t);
  await assert.doesNotReject(() => f.gate("github push"));
});

test("a same-version source checkout behind the default-branch tip stays refused", async (t) => {
  const f = await sourceCheckout(t);
  const tip = await commitFile(f.remote, "docs/main.md", "main moved\n");
  for (const commandName of storyCommands)
    await assert.rejects(
      () => f.gate(commandName),
      (error) => error.message.includes(tip),
      commandName,
    );
});

test("a same-version story branch lacking the source default-branch tip stays refused", async (t) => {
  const f = await sourceCheckout(t);
  git(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  await commitFile(f.root, "docs/story.md", "story work\n");
  const tip = await commitFile(f.remote, "docs/main.md", "main moved\n");
  for (const commandName of storyCommands)
    await assert.rejects(
      () => f.gate(commandName),
      (error) => error.message.includes(tip),
      commandName,
    );
});

const issueWorktreeCommands = [...storyCommands, "orchestrator verify", "orchestrator handoff"];

test("the refusal for a story branch lacking the source default-branch tip names an up-to-date checkout's CLI and no merge into the branch", async (t) => {
  const f = await sourceCheckout(t);
  git(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  const head = await commitFile(f.root, "docs/story.md", "story work\n");
  const tip = await commitFile(f.remote, "docs/main.md", "main moved\n");
  for (const commandName of issueWorktreeCommands) {
    const cli = commandName.split(" ")[0];
    await assert.rejects(
      () => f.gate(commandName),
      ({ message }) => {
        assert.ok(message.includes(tip), message);
        assert.match(
          message,
          new RegExp(`\\bnode\\s+["']?[^"'\\s]+/scripts/${cli}\\.mjs\\b`),
          message,
        );
        assert.match(message, /\bissue worktree\b/i, message);
        assert.doesNotMatch(message, /\bgit\s+merge\s+(?!--ff-only\b)/, message);
        assert.doesNotMatch(message, /\bgit\s+rebase\b/, message);
        return true;
      },
      commandName,
    );
  }
  assert.equal(git(f.root, "rev-parse", "HEAD"), head);
});

test("an up-to-date checkout's CLI passes the freshness gate from a story worktree lacking the tip and leaves its head unchanged", async (t) => {
  const f = await sourceCheckout(t);
  const story = join(dirname(f.root), "story");
  git(f.root, "worktree", "add", "--quiet", "-b", "agent/issue-7", story);
  const head = await commitFile(story, "docs/story.md", "story work\n");
  const tip = await commitFile(f.remote, "docs/main.md", "main moved\n");
  git(f.root, "pull", "--quiet", "--ff-only", f.remote, "main");
  assert.equal(git(f.root, "rev-parse", "HEAD"), tip);
  const run = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === sourceRemoteUrl ? f.remote : arg)),
      options,
    );
  const { gateCliFreshness } = await import(
    pathToFileURL(join(f.root, "scripts/lib/freshness.mjs")).href
  );
  for (const commandName of issueWorktreeCommands)
    await assert.doesNotReject(
      () => gateCliFreshness(commandName, { root: story, git: run }),
      commandName,
    );
  assert.equal(git(story, "rev-parse", "HEAD"), head);
});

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
async function shallowSourceClone(t, shape, { version, failDeepening = false } = {}) {
  const directory = await scratch(t);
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
  git(remote, "add", "--all");
  git(remote, "commit", "-m", "Source main");
  git(remote, "switch", "--quiet", "-c", "story");
  await commitFile(remote, "docs/story.md", "story work\n");
  git(remote, "switch", "--quiet", "main");
  await commitFile(remote, "docs/main-1.md", "main moved\n");
  const tip = await commitFile(remote, "docs/main-2.md", "main moved again\n");
  let checkout;
  if (shape === "merge") {
    git(remote, "switch", "--quiet", "-c", "pull/1/merge");
    git(remote, "merge", "--quiet", "--no-ff", "--no-edit", "story");
    checkout = "pull/1/merge";
  } else if (shape === "descendant") {
    git(remote, "switch", "--quiet", "-c", "rebased-story");
    await commitFile(remote, "docs/story.md", "story work\n");
    await commitFile(remote, "docs/more.md", "more story work\n");
    checkout = "rebased-story";
  } else checkout = "story";
  if (version) {
    git(remote, "switch", "--quiet", checkout);
    await commitFile(remote, "package.json", sourceManifest(version));
  }
  git(remote, "switch", "--quiet", "main");
  const head = git(remote, "rev-parse", checkout);
  const fileUrl = pathToFileURL(remote).href;
  git(directory, "clone", "--quiet", "--depth", "1", "--branch", checkout, fileUrl, root);
  assert.equal(git(root, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  git(root, "remote", "set-url", "origin", sourceRemoteUrl);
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
function isDeepeningFetch(args) {
  return args.includes("fetch") && args.some((arg) => DEEPENING_FETCH_OPTION.test(arg));
}

/** Asserts that every fetch the gate ran disabled credential helpers and carried no token. */
function assertCredentialFreeFetches(calls) {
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

test("a same-version PR merge commit containing the source default-branch tip passes the freshness gate in a shallow clone", async (t) => {
  const f = await shallowSourceClone(t, "merge");
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  assertCredentialFreeFetches(f.calls);
});

test("a same-version story commit descending from the source default-branch tip passes the freshness gate in a shallow clone", async (t) => {
  const f = await shallowSourceClone(t, "descendant");
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  assertCredentialFreeFetches(f.calls);
});

test("a same-version story commit lacking the source default-branch tip stays refused in a shallow clone", async (t) => {
  const f = await shallowSourceClone(t, "lacking");
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.rejects(
      () => f.gate(commandName),
      ({ message }) => {
        assert.ok(message.includes(f.tip), message);
        assert.match(message, /revision differs from the required revision/, message);
        return true;
      },
      commandName,
    );
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
});

const [sourceMajor] = sourceVersion.split(".").map(Number);
const newerVersion = `${sourceMajor + 1}.0.0`;
const olderVersion = "0.0.0";

/** Returns the diagnostics the gate printed through the mocked console.error. */
const printedWarnings = () =>
  console.error.mock.calls.map(({ arguments: [message] }) => `${message}`);

test("read-only commands warn that freshness could not be verified and continue when deepening a same-version shallow clone fails", async (t) => {
  const f = await shallowSourceClone(t, "lacking", { failDeepening: true });
  for (const commandName of readOnly) {
    console.error.mock.resetCalls();
    await assert.doesNotReject(() => f.gate(commandName), commandName);
    const warnings = printedWarnings().filter((message) => message.includes(commandName));
    assert.ok(
      warnings.some((message) => /\b(?:cannot|could not|unable to)\b[^.]*\bverif/i.test(message)),
      `grait ${commandName} warns that CLI freshness could not be verified`,
    );
  }
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
});

test("state-changing commands stay refused when deepening a same-version shallow clone fails", async (t) => {
  const f = await shallowSourceClone(t, "lacking", { failDeepening: true });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.rejects(() => f.gate(commandName), commandName);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
});

test("a newer-version shallow clone passes the freshness gate without deepening its history", async (t) => {
  assert.ok(newerVersion !== sourceVersion);
  const f = await shallowSourceClone(t, "lacking", { version: newerVersion });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker", ...readOnly])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
  assert.deepEqual(
    f.calls.filter(({ args }) => isDeepeningFetch(args)).map(({ args }) => args.join(" ")),
    [],
    "no deepening fetch for a newer CLI",
  );
  assert.equal(git(f.root, "rev-parse", "--is-shallow-repository"), "true");
});

test("a newer-version shallow clone passes the freshness gate even when deepening would fail", async (t) => {
  const f = await shallowSourceClone(t, "lacking", { version: newerVersion, failDeepening: true });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker", ...readOnly])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
});

test("an older-version shallow clone is refused without deepening its history", async (t) => {
  assert.ok(sourceVersion !== olderVersion, "the source version is above 0.0.0");
  const f = await shallowSourceClone(t, "lacking", { version: olderVersion });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.rejects(
      () => f.gate(commandName),
      ({ message }) => {
        assert.match(message, /older/, message);
        return true;
      },
      commandName,
    );
  assert.deepEqual(
    f.calls.filter(({ args }) => isDeepeningFetch(args)).map(({ args }) => args.join(" ")),
    [],
    "no deepening fetch for an older CLI",
  );
});

/** Loads the gate as a packaged runtime outside any checkout, aimed at the given target repository. */
async function packagedGate(t, targetRepository) {
  const directory = await scratch(t);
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
  git(root, "remote", "add", "origin", `https://github.com/${targetRepository}.git`);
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

test("a packaged CLI older than the source default branch refuses state-changing commands in rodush/grait", async (t) => {
  const { gate } = await packagedGate(t, "rodush/grait");
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      (error) => {
        assert.ok(error.message.includes(sourceVersion), `${commandName}: running version`);
        assert.match(error.message, /99\.0\.0/, `${commandName}: required version`);
        assert.ok(
          error.message.includes("npm install --global --ignore-scripts @rodush/grait@99.0.0"),
          `${commandName}: update command`,
        );
        assert.doesNotMatch(error.message, /npm run (orchestrator|github)/, commandName);
        return true;
      },
      commandName,
    );
});

test("a packaged CLI older than the source default branch warns for read-only commands in rodush/grait", async (t) => {
  const { gate, warnings } = await packagedGate(t, "rodush/grait");
  for (const commandName of readOnly) await gate(commandName);
  assert.equal(warnings.length, readOnly.length);
  for (const warning of warnings) assert.match(warning, /99\.0\.0/);
});

test("a packaged CLI stays ungated in an unrelated repository without an installation pin", async (t) => {
  const { gate, warnings } = await packagedGate(t, repo);
  for (const commandName of [...stateChanging, ...readOnly])
    await assert.doesNotReject(() => gate(commandName), commandName);
  assert.deepEqual(warnings, []);
});

test("the outdated-CLI refusal for a pinned adopter names a command that install-global accepts", async (t) => {
  const root = await adopter(t, { version: "99.0.0", revision: revisionB });
  const result = runCli("orchestrator.mjs", ["claim", "--issue", "1"], root);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /install-global\s+--revision/);
  assert.match(
    result.stderr,
    /npm exec --yes --ignore-scripts --package=["']?@rodush\/grait@99\.0\.0["']? -- grait install-global/,
  );
});

for (const [name, args] of [
  ["ready", ["--issue", "1", "--file", "missing.json"]],
  ["rescope", ["--issue", "1", "--file", "missing.json"]],
  ["worktree", ["--issue", "1"]],
  ["worker", ["--issue", "1", "--role", "test"]],
  ["verify", ["--issue", "1", "--phase", "green"]],
  ["handoff", ["--issue", "1", "--reason", "Correction"]],
]) {
  test(`orchestrator ${name} refuses an outdated CLI before reading configuration or calling GitHub`, async (t) => {
    const root = await adopter(t, { version: "99.0.0", revision: revisionB });
    const result = runCli("orchestrator.mjs", [name, ...args], root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /99\.0\.0/);
    assert.ok(result.stderr.includes(revisionB));
    assert.doesNotMatch(result.stderr, /workflow\.config\.json/);
  });
}

test("the public default-branch lookup disables credential helpers", async (t) => {
  const directory = await scratch(t);
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await mkdir(root);
  await initRepository(remote);
  await initRepository(root);
  await commitFile(remote, "package.json", sourceManifest("0.12.0"));
  const fetches = [];
  const run = localRemote(root, remote);
  await exported("trustedDefaultBranchCli")({
    root,
    repo,
    defaultBranch: "main",
    git: (program, args, options) => {
      if (args.includes("fetch")) fetches.push({ args, env: options?.env });
      return run(program, args, options);
    },
  });
  assert.ok(fetches.length, "The lookup fetches the default branch");
  for (const { args, env } of fetches) {
    const options = args.slice(0, args.indexOf("fetch"));
    assert.ok(
      options.some((arg, index) => arg === "credential.helper=" && options[index - 1] === "-c"),
      "The fetch resets credential helpers",
    );
    assert.ok(
      !options.some((arg) => /^credential\.helper=.+/.test(arg)),
      "No helper is configured for the public fetch",
    );
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) assert.ok(!env?.[name], name);
  }
});

test("a failed default-branch lookup names the repository and branch", async (t) => {
  const root = await scratch(t);
  await initRepository(root);
  await assert.rejects(
    () =>
      exported("assertDefaultBranchCurrent")({
        root,
        repo,
        defaultBranch: "trunk",
        git: localRemote(root, join(root, "does-not-exist")),
      }),
    (error) => {
      assert.ok(error.message.includes(repo), "repository");
      assert.match(error.message, /\btrunk\b/, "branch");
      return true;
    },
  );
});

test("stale-Green guidance omits resume-review when the head equals the recorded head", async (t) => {
  const f = await branchFixture(t);
  const message = await exported("missingGreenMessage")({
    root: f.root,
    git: localRemote(f.root, f.remote),
    pr: 115,
    recordedHead: f.base,
    head: f.base,
  });
  assert.match(message, /Current-head Green evidence is required/);
  assert.doesNotMatch(message, /resume-review/);
  assert.doesNotMatch(message, /advanced past/);
});

test("the default-branch update command targets the default branch when another branch is checked out", async (t) => {
  const f = await branchFixture(t);
  git(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  const ahead = await commitFile(f.remote, "docs.md", "new\n");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(f.base), "local SHA");
    assert.ok(error.message.includes(ahead), "remote SHA");
    assert.match(
      error.message,
      /\bgit (?:switch|checkout) main\b|\bmain:main\b/,
      "The command switches to main or updates it by refspec",
    );
    return true;
  });
});

test("a missing local default branch is refused with the remote SHA and a command", async (t) => {
  const f = await branchFixture(t);
  git(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  git(f.root, "branch", "--quiet", "-D", "main");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(f.base), "remote SHA");
    assert.match(error.message, /\bgit (fetch|switch|checkout|branch)\b/);
    assert.match(error.message, /\bmain\b/);
    return true;
  });
});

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

async function nextRefusal(t, shape) {
  const directory = await scratch(t);
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  const branch = "agent/issue-1";
  await mkdir(remote);
  await initRepository(remote);
  git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  const base = await commitFile(remote, "README.md", "base\n");
  git(remote, "switch", "--quiet", "-c", branch);
  const green = await commitFile(remote, "green.md", "green\n");
  git(directory, "clone", "--quiet", "--branch", branch, remote, root);
  // Every fetch of the repository URL or of origin stays on disk.
  git(root, "remote", "set-url", "origin", remoteUrl);
  git(root, "config", `url.${remote}.insteadOf`, remoteUrl);
  let localHead = green;
  if (shape === "unpushed") {
    git(root, "config", "user.name", "Freshness Test");
    git(root, "config", "user.email", "freshness@example.test");
    git(root, "config", "commit.gpgsign", "false");
    localHead = await commitFile(root, "local.md", "not pushed\n");
  } else if (shape === "update-branch") {
    git(remote, "switch", "--quiet", "main");
    await commitFile(remote, "main.md", "main moved\n");
    git(remote, "switch", "--quiet", branch);
    git(remote, "merge", "--quiet", "--no-edit", "main");
  } else {
    git(remote, "reset", "--quiet", "--hard", base);
    await commitFile(remote, "rewritten.md", "rewritten\n");
  }
  const remoteHead = git(remote, "rev-parse", "HEAD");
  git(remote, "update-ref", "refs/pull/7/head", remoteHead);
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
  assert.equal(git(root, "rev-parse", "HEAD"), localHead);
  assert.equal(state.tdd.head, green);
  assert.deepEqual(saved, []);
  return { message, green };
}

test("next points to resume-review when only the remote PR head advanced past recorded Green", async (t) => {
  const { message, green } = await nextRefusal(t, "update-branch");
  assert.ok(message.includes("grait orchestrator resume-review --pr 7"), message);
  assert.ok(message.includes(green), message);
});

test("next omits resume-review when the remote PR head does not descend from recorded Green", async (t) => {
  const { message } = await nextRefusal(t, "rewritten");
  assert.doesNotMatch(message, /resume-review/);
});

test("next reports unpublished local commits after recorded Green without claiming the PR head advanced", async (t) => {
  const { message } = await nextRefusal(t, "unpushed");
  assert.match(message, /Current-head Green evidence is required/);
  assert.doesNotMatch(message, /resume-review/);
  assert.doesNotMatch(message, /PR head\b.*\badvanced/i);
  assert.match(message, /\b(?:unpublished|unpushed)\b/i);
});
