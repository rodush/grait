import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { command } from "../scripts/lib/setup-process.mjs";
import {
  freshness,
  repo,
  remoteUrl,
  stateChanging,
  readOnly,
  initRepository,
  createLocalRemoteRunner,
  createBranchFixture,
  runCli,
  createAdopterFixture,
  sourceRemoteUrl,
  copiedGate,
  assertUngated,
  sourceVersion,
  sourceManifest,
  createSourceCheckout,
  createShallowSourceClone,
  isDeepeningFetch,
  assertCredentialFreeFetches,
  printedWarnings,
  packagedGate,
  nextRefusal,
} from "./helpers/cli-freshness.mjs";
import { runGitCommand, commitFile } from "./helpers/git.mjs";
import { createScratchDirectory } from "./helpers/files.mjs";

const revisionA = "a".repeat(40);
const revisionB = "b".repeat(40);
const instead = "npm run orchestrator --";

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
      freshness.assessCliFreshness({ running, required }).fresh,
      fresh,
      JSON.stringify(running),
    );
  }
  assert.equal(
    freshness.assessCliFreshness({
      running: { version: "0.10.0", revision: revisionB },
      required: { version: "0.10.0" },
    }).fresh,
    true,
    "A requirement without a revision compares versions only",
  );
  assert.equal(
    freshness.assessCliFreshness({
      running: { version: "0.10.0", revision: revisionA },
      required: { version: "unreadable", revision: revisionA },
    }).fresh,
    false,
    "An unreadable requirement is never assumed to be satisfied",
  );
});

test("state-changing commands refuse a stale or unknown CLI and name both versions and the replacement command", () => {
  const required = { version: "0.10.0", revision: revisionB };
  for (const commandName of stateChanging) {
    for (const running of [
      { version: "0.4.0", revision: revisionA },
      { version: "0.10.0", revision: revisionA },
      { version: "unknown", revision: revisionA },
    ]) {
      assert.throws(
        () => freshness.enforceCliFreshness({ command: commandName, running, required, instead }),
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
    const result = freshness.enforceCliFreshness({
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
      const result = freshness.enforceCliFreshness({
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
      !freshness.enforceCliFreshness({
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
  const root = await createScratchDirectory(t);
  assert.equal(await freshness.readInstallationPin(root), null);
  await mkdir(join(root, ".grait"));
  await writeFile(
    join(root, ".grait/installation.json"),
    JSON.stringify({ version: "0.10.0", revision: revisionA, harness: "codex" }),
  );
  assert.deepEqual(await freshness.readInstallationPin(root), {
    version: "0.10.0",
    revision: revisionA,
  });
  await writeFile(join(root, ".grait/installation.json"), "{not json");
  await assert.rejects(() => freshness.readInstallationPin(root), /installation/i);
});

test("the trusted default-branch CLI is read from the remote without credentials", async (t) => {
  const directory = await createScratchDirectory(t);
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
  const required = await freshness.trustedDefaultBranchCli({
    root,
    repo,
    defaultBranch: "main",
    git: createLocalRemoteRunner(root, remote),
  });
  assert.equal(required.version, "0.12.0");
  assert.equal(required.revision, tip);
});

test("a matching local default branch passes the freshness check", async (t) => {
  const f = await createBranchFixture(t);
  await assert.doesNotReject(f.check());
});

test("a local default branch behind the remote is refused with both SHAs and the update command", async (t) => {
  const f = await createBranchFixture(t);
  const ahead = await commitFile(f.remote, "docs.md", "new\n");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(f.base), "local SHA");
    assert.ok(error.message.includes(ahead), "remote SHA");
    assert.match(error.message, /\bgit (fetch|pull|merge)\b/);
    return true;
  });
});

test("a diverged local default branch is refused with both SHAs", async (t) => {
  const f = await createBranchFixture(t);
  const remoteTip = await commitFile(f.remote, "remote.md", "remote\n");
  const localTip = await commitFile(f.root, "local.md", "local\n");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(localTip), "local SHA");
    assert.ok(error.message.includes(remoteTip), "remote SHA");
    return true;
  });
});

test("stale-Green guidance names resume-review only when the recorded head is an ancestor", async (t) => {
  const f = await createBranchFixture(t);
  const recordedHead = await commitFile(f.root, "green.md", "green\n");
  const head = await commitFile(f.root, "later.md", "later\n");
  const run = createLocalRemoteRunner(f.root, f.remote);
  const advanced = await freshness.missingGreenMessage({
    root: f.root,
    git: run,
    pr: 115,
    recordedHead,
    head,
  });
  assert.ok(advanced.includes("grait orchestrator resume-review --pr 115"));
  assert.ok(advanced.includes(recordedHead));

  runGitCommand(f.root, "switch", "--quiet", "-c", "rewritten", f.base);
  const rewritten = await commitFile(f.root, "other.md", "other\n");
  for (const unrelated of [recordedHead, undefined, "c".repeat(40)]) {
    const message = await freshness.missingGreenMessage({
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

test("state-changing CLI commands refuse an outdated CLI before reading configuration or calling GitHub", async (t) => {
  const root = await createAdopterFixture(t, { version: "99.0.0", revision: revisionB });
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
  const root = await createAdopterFixture(t, { version: "99.0.0", revision: revisionB });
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
  const root = await createAdopterFixture(t, { version: "0.0.1" });
  const result = runCli("orchestrator.mjs", ["claim", "--issue", "1"], root);
  assert.match(result.stderr, /workflow\.config\.json/);
  assert.doesNotMatch(result.stderr, /0\.0\.1/);
});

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
    assert.equal(freshness.assessCliFreshness({ running, required }).fresh, true);
    for (const commandName of [...stateChanging, ...readOnly])
      assert.doesNotThrow(() => {
        const result = freshness.enforceCliFreshness({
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
      freshness.assessCliFreshness({ running, required }).fresh,
      false,
      JSON.stringify(running),
    );
});

const storyCommands = ["github push", "github pr", "orchestrator next", "orchestrator review"];

test("a same-version story branch ahead of the source default branch passes the freshness gate", async (t) => {
  const f = await createSourceCheckout(t);
  runGitCommand(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  await commitFile(f.root, "docs/story.md", "story work\n");
  await commitFile(f.root, "docs/more.md", "more story work\n");
  for (const commandName of storyCommands)
    await assert.doesNotReject(() => f.gate(commandName), commandName);
});

test("a same-version story branch containing a merged source default-branch tip passes the freshness gate", async (t) => {
  const f = await createSourceCheckout(t);
  runGitCommand(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  await commitFile(f.root, "docs/story.md", "story work\n");
  await commitFile(f.remote, "docs/main.md", "main moved\n");
  runGitCommand(f.root, "fetch", "--quiet", f.remote, "main");
  runGitCommand(f.root, "merge", "--quiet", "--no-edit", "FETCH_HEAD");
  for (const commandName of storyCommands)
    await assert.doesNotReject(() => f.gate(commandName), commandName);
});

test("a source checkout equal to the default-branch tip passes the freshness gate", async (t) => {
  const f = await createSourceCheckout(t);
  await assert.doesNotReject(() => f.gate("github push"));
});

test("a same-version source checkout behind the default-branch tip stays refused", async (t) => {
  const f = await createSourceCheckout(t);
  const tip = await commitFile(f.remote, "docs/main.md", "main moved\n");
  for (const commandName of storyCommands)
    await assert.rejects(
      () => f.gate(commandName),
      (error) => error.message.includes(tip),
      commandName,
    );
});

test("a same-version story branch lacking the source default-branch tip stays refused", async (t) => {
  const f = await createSourceCheckout(t);
  runGitCommand(f.root, "switch", "--quiet", "-c", "agent/issue-7");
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
  const f = await createSourceCheckout(t);
  runGitCommand(f.root, "switch", "--quiet", "-c", "agent/issue-7");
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
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), head);
});

test("an up-to-date checkout's CLI passes the freshness gate from a story worktree lacking the tip and leaves its head unchanged", async (t) => {
  const f = await createSourceCheckout(t);
  const story = join(dirname(f.root), "story");
  runGitCommand(f.root, "worktree", "add", "--quiet", "-b", "agent/issue-7", story);
  const head = await commitFile(story, "docs/story.md", "story work\n");
  const tip = await commitFile(f.remote, "docs/main.md", "main moved\n");
  runGitCommand(f.root, "pull", "--quiet", "--ff-only", f.remote, "main");
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), tip);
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
  assert.equal(runGitCommand(story, "rev-parse", "HEAD"), head);
});

test("a same-version PR merge commit containing the source default-branch tip passes the freshness gate in a shallow clone", async (t) => {
  const f = await createShallowSourceClone(t, "merge");
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), f.head);
  assertCredentialFreeFetches(f.calls);
});

test("a same-version story commit descending from the source default-branch tip passes the freshness gate in a shallow clone", async (t) => {
  const f = await createShallowSourceClone(t, "descendant");
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), f.head);
  assertCredentialFreeFetches(f.calls);
});

test("a same-version story commit lacking the source default-branch tip stays refused in a shallow clone", async (t) => {
  const f = await createShallowSourceClone(t, "lacking");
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
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), f.head);
});

const [sourceMajor] = sourceVersion.split(".").map(Number);
const newerVersion = `${sourceMajor + 1}.0.0`;
const olderVersion = "0.0.0";

test("read-only commands warn that freshness could not be verified and continue when deepening a same-version shallow clone fails", async (t) => {
  const f = await createShallowSourceClone(t, "lacking", { failDeepening: true });
  for (const commandName of readOnly) {
    console.error.mock.resetCalls();
    await assert.doesNotReject(() => f.gate(commandName), commandName);
    const warnings = printedWarnings().filter((message) => message.includes(commandName));
    assert.ok(
      warnings.some((message) => /\b(?:cannot|could not|unable to)\b[^.]*\bverif/i.test(message)),
      `grait ${commandName} warns that CLI freshness could not be verified`,
    );
  }
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), f.head);
});

test("state-changing commands stay refused when deepening a same-version shallow clone fails", async (t) => {
  const f = await createShallowSourceClone(t, "lacking", { failDeepening: true });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker"])
    await assert.rejects(() => f.gate(commandName), commandName);
  assert.equal(runGitCommand(f.root, "rev-parse", "HEAD"), f.head);
});

test("a newer-version shallow clone passes the freshness gate without deepening its history", async (t) => {
  assert.ok(newerVersion !== sourceVersion);
  const f = await createShallowSourceClone(t, "lacking", { version: newerVersion });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker", ...readOnly])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
  assert.deepEqual(
    f.calls.filter(({ args }) => isDeepeningFetch(args)).map(({ args }) => args.join(" ")),
    [],
    "no deepening fetch for a newer CLI",
  );
  assert.equal(runGitCommand(f.root, "rev-parse", "--is-shallow-repository"), "true");
});

test("a newer-version shallow clone passes the freshness gate even when deepening would fail", async (t) => {
  const f = await createShallowSourceClone(t, "lacking", {
    version: newerVersion,
    failDeepening: true,
  });
  for (const commandName of [...issueWorktreeCommands, "orchestrator worker", ...readOnly])
    await assert.doesNotReject(() => f.gate(commandName), commandName);
});

test("an older-version shallow clone is refused without deepening its history", async (t) => {
  assert.ok(sourceVersion !== olderVersion, "the source version is above 0.0.0");
  const f = await createShallowSourceClone(t, "lacking", { version: olderVersion });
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
  const root = await createAdopterFixture(t, { version: "99.0.0", revision: revisionB });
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
    const root = await createAdopterFixture(t, { version: "99.0.0", revision: revisionB });
    const result = runCli("orchestrator.mjs", [name, ...args], root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /99\.0\.0/);
    assert.ok(result.stderr.includes(revisionB));
    assert.doesNotMatch(result.stderr, /workflow\.config\.json/);
  });
}

test("the public default-branch lookup disables credential helpers", async (t) => {
  const directory = await createScratchDirectory(t);
  const remote = join(directory, "remote");
  const root = join(directory, "checkout");
  await mkdir(remote);
  await mkdir(root);
  await initRepository(remote);
  await initRepository(root);
  await commitFile(remote, "package.json", sourceManifest("0.12.0"));
  const fetches = [];
  const run = createLocalRemoteRunner(root, remote);
  await freshness.trustedDefaultBranchCli({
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
  const root = await createScratchDirectory(t);
  await initRepository(root);
  await assert.rejects(
    () =>
      freshness.assertDefaultBranchCurrent({
        root,
        repo,
        defaultBranch: "trunk",
        git: createLocalRemoteRunner(root, join(root, "does-not-exist")),
      }),
    (error) => {
      assert.ok(error.message.includes(repo), "repository");
      assert.match(error.message, /\btrunk\b/, "branch");
      return true;
    },
  );
});

test("stale-Green guidance omits resume-review when the head equals the recorded head", async (t) => {
  const f = await createBranchFixture(t);
  const message = await freshness.missingGreenMessage({
    root: f.root,
    git: createLocalRemoteRunner(f.root, f.remote),
    pr: 115,
    recordedHead: f.base,
    head: f.base,
  });
  assert.match(message, /Current-head Green evidence is required/);
  assert.doesNotMatch(message, /resume-review/);
  assert.doesNotMatch(message, /advanced past/);
});

test("the default-branch update command targets the default branch when another branch is checked out", async (t) => {
  const f = await createBranchFixture(t);
  runGitCommand(f.root, "switch", "--quiet", "-c", "agent/issue-7");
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
  const f = await createBranchFixture(t);
  runGitCommand(f.root, "switch", "--quiet", "-c", "agent/issue-7");
  runGitCommand(f.root, "branch", "--quiet", "-D", "main");
  await assert.rejects(f.check, (error) => {
    assert.ok(error.message.includes(f.base), "remote SHA");
    assert.match(error.message, /\bgit (fetch|switch|checkout|branch)\b/);
    assert.match(error.message, /\bmain\b/);
    return true;
  });
});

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
