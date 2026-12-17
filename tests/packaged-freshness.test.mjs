import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { command } from "../scripts/lib/setup-process.mjs";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceUrl = "https://github.com/rodush/grait.git";
const version = "5.4.3";
const stateChanging = [
  ...[
    "ready",
    "rescope",
    "claim",
    "worktree",
    "worker",
    "verify",
    "handoff",
    "next",
    "resume-review",
    "review",
    "ready-pr",
    "sync",
  ].map((task) => `orchestrator ${task}`),
  "github push",
  "github pr",
];
const readOnly = ["orchestrator status", "github checks"];
const manifest = (value, extra = {}) =>
  JSON.stringify({ type: "module", version: value, ...extra });

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function configure(directory) {
  git(directory, "config", "user.name", "Freshness Test");
  git(directory, "config", "user.email", "freshness@example.test");
  git(directory, "config", "commit.gpgsign", "false");
}

async function commitFile(directory, path, content) {
  await mkdir(join(directory, "docs"), { recursive: true });
  await writeFile(join(directory, path), content);
  git(directory, "add", "--", path);
  git(directory, "commit", "-m", `Update ${path}`);
  return git(directory, "rev-parse", "HEAD");
}

/**
 * A source-like remote: a release commit, two merges without a release, and a branch that
 * forked from the release commit and never merged.
 */
async function sourceRemote(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-packaged-freshness-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote");
  await mkdir(remote);
  git(remote, "init", "--initial-branch=main");
  configure(remote);
  const release = await commitFile(
    remote,
    "package.json",
    manifest(version, { graitMinCliVersion: version }),
  );
  git(remote, "switch", "--quiet", "-c", "branch-build");
  const branchBuild = await commitFile(remote, "docs/branch.md", "branch work\n");
  git(remote, "switch", "--quiet", "main");
  await commitFile(remote, "docs/first.md", "merge without release\n");
  const tip = await commitFile(remote, "docs/second.md", "another merge without release\n");
  git(remote, "switch", "--quiet", "-c", "ahead-build");
  const aheadBuild = await commitFile(remote, "docs/ahead.md", "built on top of main\n");
  git(remote, "switch", "--quiet", "main");
  return { directory, remote, release, branchBuild, aheadBuild, tip };
}

function cloneTarget(f, { branch = "main", shallow = false, origin = sourceUrl } = {}) {
  const root = join(f.directory, "target");
  git(
    f.directory,
    "clone",
    "--quiet",
    ...(shallow ? ["--depth", "1"] : []),
    "--branch",
    branch,
    pathToFileURL(f.remote).href,
    root,
  );
  configure(root);
  git(root, "remote", "set-url", "origin", origin);
  return root;
}

/** Loads the gate as a packaged runtime with the given release identity. */
async function packaged(t, f, root, { revision, runningVersion = version, failDeepening = false }) {
  await writeFile(
    join(f.directory, "workflow.json"),
    JSON.stringify({ controllerRepository: "rodush/grait" }),
  );
  await cp(join(f.directory, "workflow.json"), join(root, "workflow.config.json"));
  const installed = join(f.directory, "package");
  await cp(join(sourceRoot, "scripts"), join(installed, "dist"), { recursive: true });
  for (const path of ["package.json", "dist/package.json"])
    await writeFile(
      join(installed, path),
      manifest(runningVersion, revision ? { graitSourceRevision: revision } : {}),
    );
  globalThis.GRAIT_BUNDLED = true;
  let gateCliFreshness;
  try {
    ({ gateCliFreshness } = await import(
      pathToFileURL(join(installed, "dist/lib/freshness.mjs")).href
    ));
  } finally {
    delete globalThis.GRAIT_BUNDLED;
  }
  const calls = [];
  const run = (program, args, options = {}) => {
    calls.push({ args: [...args], env: options.env });
    if (
      failDeepening &&
      args.includes("fetch") &&
      args.some((a) => /^--(unshallow|deepen)/.test(a))
    ) {
      if (options.allowFailure)
        return Promise.resolve({ stdout: "", stderr: "simulated network failure", code: 128 });
      return Promise.reject(new Error("git command failed (exit 128): simulated network failure"));
    }
    return command(
      program,
      args.map((arg) => (arg === sourceUrl ? f.remote : arg)),
      { ...options, env: { ...(options.env || process.env), GIT_ALLOW_PROTOCOL: "file" } },
    );
  };
  const warnings = [];
  t.mock.method(console, "error", (...args) => warnings.push(args.join(" ")));
  const gate = (commandName) => gateCliFreshness(commandName, { root, git: run });
  return { gate, warnings, calls };
}

async function assertPasses({ gate, warnings }) {
  for (const commandName of [...stateChanging, ...readOnly])
    await assert.doesNotReject(() => gate(commandName), commandName);
  assert.deepEqual(warnings, []);
}

async function assertRefused({ gate }, commands = stateChanging) {
  for (const commandName of commands)
    await assert.rejects(() => gate(commandName), /Refusing grait/, commandName);
}

async function assertWarns({ gate, warnings }) {
  for (const commandName of readOnly) {
    warnings.length = 0;
    await assert.doesNotReject(() => gate(commandName), commandName);
    assert.ok(
      warnings.some((message) => /outdated CLI/.test(message)),
      `${commandName} warns about an outdated CLI`,
    );
  }
}

function assertUpdateCommand(message, requiredVersion) {
  assert.ok(
    message.includes(`npm install --global --ignore-scripts @rodush/grait@${requiredVersion}`),
    "the diagnostic names the global update command",
  );
  assert.doesNotMatch(message, /npm run (orchestrator|github)/);
}

test("a packaged CLI built from the source default-branch tip passes for every command", async (t) => {
  const f = await sourceRemote(t);
  await assertPasses(await packaged(t, f, cloneTarget(f), { revision: f.tip }));
});

test("a same-version packaged CLI whose revision the default branch contains passes for every command", async (t) => {
  const f = await sourceRemote(t);
  await assertPasses(await packaged(t, f, cloneTarget(f), { revision: f.release }));
});

test("a same-version packaged release passes from a story checkout that lacks the default-branch tip", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { branch: "branch-build" });
  const head = git(root, "rev-parse", "HEAD");
  await assertPasses(await packaged(t, f, root, { revision: f.release }));
  assert.equal(git(root, "rev-parse", "HEAD"), head);
});

test("a same-version packaged release passes in a shallow checkout through credential-free fetches", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { shallow: true });
  assert.equal(git(root, "rev-parse", "--is-shallow-repository"), "true");
  const run = await packaged(t, f, root, { revision: f.release });
  await assertPasses(run);
  const fetches = run.calls.filter(({ args }) => args.includes("fetch"));
  assert.ok(fetches.length);
  for (const { args, env } of fetches) {
    const helper = args.indexOf("credential.helper=");
    assert.ok(helper > 0 && args[helper - 1] === "-c" && helper < args.indexOf("fetch"));
    assert.ok(!args.some((arg) => /^credential\.helper=.+/.test(arg)));
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) assert.equal(env?.[name], undefined, name);
  }
});

test("a same-version packaged CLI built from a branch outside default-branch history is refused", async (t) => {
  const f = await sourceRemote(t);
  const run = await packaged(t, f, cloneTarget(f), { revision: f.branchBuild });
  await assertRefused(run);
  await assertWarns(run);
});

test("a same-version packaged CLI built on top of the default-branch tip is refused", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { branch: "ahead-build" });
  await assertRefused(await packaged(t, f, root, { revision: f.aheadBuild }));
});

test("a same-version packaged CLI built on top of the default-branch tip warns for read-only commands", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { branch: "ahead-build" });
  await assertWarns(await packaged(t, f, root, { revision: f.aheadBuild }));
});

test("a same-version packaged CLI whose revision is unknown to the checkout is refused", async (t) => {
  const f = await sourceRemote(t);
  await assertRefused(await packaged(t, f, cloneTarget(f), { revision: "c".repeat(40) }));
});

test("a same-version packaged CLI outside default-branch history is refused in a shallow checkout", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { shallow: true });
  await assertRefused(await packaged(t, f, root, { revision: f.branchBuild }));
});

test("a same-version packaged CLI without a source revision is refused for state-changing commands", async (t) => {
  const f = await sourceRemote(t);
  await assertRefused(await packaged(t, f, cloneTarget(f), {}));
});

test("a same-version packaged CLI without a source revision warns for read-only commands", async (t) => {
  const f = await sourceRemote(t);
  await assertWarns(await packaged(t, f, cloneTarget(f), {}));
});

test("an older packaged CLI is refused even when the default branch contains its revision", async (t) => {
  const f = await sourceRemote(t);
  const run = await packaged(t, f, cloneTarget(f), {
    revision: f.release,
    runningVersion: "5.4.2",
  });
  await assertRefused(run);
  await assertWarns(run);
});

test("a newer packaged CLI passes regardless of its revision", async (t) => {
  const f = await sourceRemote(t);
  await assertPasses(
    await packaged(t, f, cloneTarget(f), { revision: f.branchBuild, runningVersion: "5.5.0" }),
  );
});

test("the refusal for an older packaged CLI names the global update command", async (t) => {
  const f = await sourceRemote(t);
  const { gate } = await packaged(t, f, cloneTarget(f), {
    revision: f.release,
    runningVersion: "5.4.2",
  });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => (assertUpdateCommand(message, version), true),
      commandName,
    );
});

test("the refusal for a packaged branch build names the global update command", async (t) => {
  const f = await sourceRemote(t);
  const { gate } = await packaged(t, f, cloneTarget(f), { revision: f.branchBuild });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => (assertUpdateCommand(message, version), true),
      commandName,
    );
});

test("the read-only warning for an older packaged CLI names the global update command", async (t) => {
  const f = await sourceRemote(t);
  const { gate, warnings } = await packaged(t, f, cloneTarget(f), {
    revision: f.release,
    runningVersion: "5.4.2",
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await gate(commandName);
    assertUpdateCommand(warnings.join("\n"), version);
  }
});

test("the read-only warning for a packaged branch build names the global update command", async (t) => {
  const f = await sourceRemote(t);
  const { gate, warnings } = await packaged(t, f, cloneTarget(f), { revision: f.branchBuild });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await gate(commandName);
    assertUpdateCommand(warnings.join("\n"), version);
  }
});

test("a packaged release stays refused for state-changing commands when shallow history cannot be fetched", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { shallow: true });
  const { gate } = await packaged(t, f, root, { revision: f.release, failDeepening: true });
  for (const commandName of stateChanging)
    await assert.rejects(() => gate(commandName), commandName);
});

test("a packaged release warns that freshness is unverified for read-only commands when shallow history cannot be fetched", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f, { shallow: true });
  const { gate, warnings } = await packaged(t, f, root, {
    revision: f.release,
    failDeepening: true,
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await assert.doesNotReject(() => gate(commandName), commandName);
    assert.ok(
      warnings.some((message) => /cannot verify/i.test(message)),
      commandName,
    );
  }
});

test("an installation pin still decides for a packaged CLI whose revision the default branch contains", async (t) => {
  const f = await sourceRemote(t);
  const root = cloneTarget(f);
  await mkdir(join(root, ".grait"));
  await writeFile(
    join(root, ".grait/installation.json"),
    JSON.stringify({ version, revision: f.tip }),
  );
  const { gate } = await packaged(t, f, root, { revision: f.release });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => /install-global/.test(message) && !/npm install --global/.test(message),
      commandName,
    );
});

const minimum = "5.2.0";
const belowMinimum = "5.1.9";
const betweenVersion = "5.3.0";
const raisedMinimum = "5.5.0";
const raisedVersion = "5.5.1";
const minimumField = /graitMinCliVersion/;

/** Merges a manifest change into the remote default branch and returns the new tip. */
function mergeManifest(f, mainVersion, extra) {
  return commitFile(f.remote, "package.json", manifest(mainVersion, extra));
}

async function remoteWithMinimum(t, graitMinCliVersion = minimum) {
  const f = await sourceRemote(t);
  f.tip = await mergeManifest(f, version, { graitMinCliVersion });
  return f;
}

test("a packaged CLI at the minimum passes for every command while main's version is newer", async (t) => {
  const f = await remoteWithMinimum(t);
  await assertPasses(
    await packaged(t, f, cloneTarget(f), { revision: f.release, runningVersion: minimum }),
  );
});

test("a packaged CLI between the minimum and main's version passes for every command", async (t) => {
  const f = await remoteWithMinimum(t);
  await assertPasses(
    await packaged(t, f, cloneTarget(f), { revision: f.release, runningVersion: betweenVersion }),
  );
});

test("a version bump on main that leaves the minimum unchanged keeps the previous release passing", async (t) => {
  const f = await remoteWithMinimum(t);
  const previous = f.tip;
  await mergeManifest(f, raisedVersion, { graitMinCliVersion: minimum });
  await assertPasses(await packaged(t, f, cloneTarget(f), { revision: previous }));
});

test("a packaged CLI between the minimum and main's version passes in a shallow checkout", async (t) => {
  const f = await remoteWithMinimum(t);
  const root = cloneTarget(f, { shallow: true });
  await assertPasses(
    await packaged(t, f, root, { revision: f.release, runningVersion: betweenVersion }),
  );
});

test("a packaged CLI between the minimum and main's version stays refused when its revision is not in main's history", async (t) => {
  const f = await remoteWithMinimum(t);
  const run = await packaged(t, f, cloneTarget(f), {
    revision: f.branchBuild,
    runningVersion: betweenVersion,
  });
  await assertRefused(run);
  await assertWarns(run);
});

test("a packaged CLI between the minimum and main's version stays refused without a source revision", async (t) => {
  const f = await remoteWithMinimum(t);
  const run = await packaged(t, f, cloneTarget(f), { runningVersion: betweenVersion });
  await assertRefused(run);
  await assertWarns(run);
});

test("the refusal below the minimum names the minimum and its update command", async (t) => {
  const f = await remoteWithMinimum(t);
  const { gate } = await packaged(t, f, cloneTarget(f), {
    revision: f.release,
    runningVersion: belowMinimum,
  });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => {
        assert.match(message, /Refusing grait/);
        assertUpdateCommand(message, minimum);
        assert.ok(
          !message.includes(`@rodush/grait@${version}`),
          "main's version is not the remedy",
        );
        return true;
      },
      commandName,
    );
});

test("the read-only warning below the minimum names the minimum and its update command", async (t) => {
  const f = await remoteWithMinimum(t);
  const { gate, warnings } = await packaged(t, f, cloneTarget(f), {
    revision: f.release,
    runningVersion: belowMinimum,
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await gate(commandName);
    assertUpdateCommand(warnings.join("\n"), minimum);
  }
});

async function assertMinimumRejected(t, f, extra) {
  await mergeManifest(f, version, extra);
  const { gate, warnings } = await packaged(t, f, cloneTarget(f), { revision: f.release });
  for (const commandName of stateChanging)
    await assert.rejects(() => gate(commandName), minimumField, commandName);
  for (const commandName of readOnly) {
    warnings.length = 0;
    await assert.doesNotReject(() => gate(commandName), commandName);
    assert.match(warnings.join("\n"), minimumField, commandName);
  }
}

test("a missing minimum on main refuses state-changing commands and warns for read-only ones", async (t) => {
  await assertMinimumRejected(t, await sourceRemote(t), {});
});

for (const [label, value] of [
  ["a two-part version", "5.2"],
  ["a v-prefixed version", "v5.2.0"],
  ["a prerelease", "5.2.0-rc.1"],
  ["a range", ">=5.2.0"],
  ["an empty string", ""],
  ["a number", 5],
  ["null", null],
])
  test(`a malformed minimum on main (${label}) refuses state-changing commands and warns for read-only ones`, async (t) => {
    await assertMinimumRejected(t, await sourceRemote(t), { graitMinCliVersion: value });
  });

test("a minimum above main's version refuses state-changing commands and warns for read-only ones", async (t) => {
  await assertMinimumRejected(t, await sourceRemote(t), { graitMinCliVersion: raisedMinimum });
});

test("the refusal after a merge raises the minimum names the minimum, its npm command and the registry-free install", async (t) => {
  const f = await sourceRemote(t);
  await mergeManifest(f, raisedVersion, { graitMinCliVersion: raisedMinimum });
  const { gate } = await packaged(t, f, cloneTarget(f), { revision: f.release });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => {
        assertUpdateCommand(message, raisedMinimum);
        for (const step of [
          /npm ci/,
          /npm run bundle/,
          /node scripts\/pack-package\.mjs --revision=\S+ --output=\S+/,
          /npm install --global --ignore-scripts (?!@rodush)\S+/,
        ])
          assert.match(message, step);
        return true;
      },
      commandName,
    );
});

test("a packaged CLI built from the tip that raised the minimum passes before that version is published", async (t) => {
  const f = await sourceRemote(t);
  const tip = await mergeManifest(f, raisedVersion, { graitMinCliVersion: raisedMinimum });
  await assertPasses(
    await packaged(t, f, cloneTarget(f), { revision: tip, runningVersion: raisedVersion }),
  );
});

test("an installation pin does not depend on the minimum declared on main", async (t) => {
  const f = await sourceRemote(t);
  await mergeManifest(f, raisedVersion, {});
  const root = cloneTarget(f);
  await mkdir(join(root, ".grait"));
  await writeFile(join(root, ".grait/installation.json"), JSON.stringify({ version }));
  await assertPasses(await packaged(t, f, root, { revision: f.release }));
});

test("source scripts whose revision the default branch contains but that lack its tip stay refused", async (t) => {
  const f = await sourceRemote(t);
  const root = join(f.directory, "source");
  git(f.directory, "clone", "--quiet", f.remote, root);
  configure(root);
  git(root, "reset", "--quiet", "--hard", f.release);
  await cp(join(sourceRoot, "scripts"), join(root, "scripts"), { recursive: true });
  await writeFile(
    join(root, "workflow.config.json"),
    JSON.stringify({ controllerRepository: "rodush/grait" }),
  );
  git(root, "remote", "set-url", "origin", sourceUrl);
  assert.equal(git(root, "rev-parse", "HEAD"), f.release);
  const { gateCliFreshness } = await import(
    pathToFileURL(join(root, "scripts/lib/freshness.mjs")).href
  );
  const run = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === sourceUrl ? f.remote : arg)),
      options,
    );
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gateCliFreshness(commandName, { root, git: run }),
      /Refusing grait/,
      commandName,
    );
});
