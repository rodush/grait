import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  assert.deepEqual(required, { version: "0.12.0", revision: tip });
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
