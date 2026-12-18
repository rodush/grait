import { runGitCommand, configureGitIdentity, commitFile } from "./git.mjs";
import { createScratchDirectory } from "./files.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { command } from "../../scripts/lib/setup-process.mjs";

export const sourceRoot = fileURLToPath(new URL("../..", import.meta.url));

export const sourceUrl = "https://github.com/rodush/grait.git";

export const version = "5.4.3";

export const stateChanging = [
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

export const readOnly = ["orchestrator status", "github checks"];

const formatPackageManifest = (value, extra = {}) =>
  JSON.stringify({ type: "module", version: value, ...extra });

/**
 * A source-like remote: a release commit, two merges without a release, and a branch that
 * forked from the release commit and never merged.
 */
export async function createSourceRemote(t) {
  const directory = await createScratchDirectory(t, "grait-packaged-freshness-");
  const remote = join(directory, "remote");
  await mkdir(remote);
  runGitCommand(remote, "init", "--initial-branch=main");
  configureGitIdentity(remote, "Freshness Test");
  const release = await commitFile(
    remote,
    "package.json",
    formatPackageManifest(version, { graitMinCliVersion: version }),
  );
  runGitCommand(remote, "switch", "--quiet", "-c", "branch-build");
  const branchBuild = await commitFile(remote, "docs/branch.md", "branch work\n");
  runGitCommand(remote, "switch", "--quiet", "main");
  await commitFile(remote, "docs/first.md", "merge without release\n");
  const tip = await commitFile(remote, "docs/second.md", "another merge without release\n");
  runGitCommand(remote, "switch", "--quiet", "-c", "ahead-build");
  const aheadBuild = await commitFile(remote, "docs/ahead.md", "built on top of main\n");
  runGitCommand(remote, "switch", "--quiet", "main");
  return { directory, remote, release, branchBuild, aheadBuild, tip };
}

export function cloneSourceTarget(
  f,
  { branch = "main", shallow = false, origin = sourceUrl } = {},
) {
  const root = join(f.directory, "target");
  runGitCommand(
    f.directory,
    "clone",
    "--quiet",
    ...(shallow ? ["--depth", "1"] : []),
    "--branch",
    branch,
    pathToFileURL(f.remote).href,
    root,
  );
  configureGitIdentity(root, "Freshness Test");
  runGitCommand(root, "remote", "set-url", "origin", origin);
  return root;
}

/** Loads the gate as a packaged runtime with the given release identity. */
export async function loadPackagedGate(
  t,
  f,
  root,
  { revision, runningVersion = version, failDeepening = false },
) {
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
      formatPackageManifest(runningVersion, revision ? { graitSourceRevision: revision } : {}),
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

export async function assertPasses({ gate, warnings }) {
  for (const commandName of [...stateChanging, ...readOnly])
    await assert.doesNotReject(() => gate(commandName), commandName);
  assert.deepEqual(warnings, []);
}

export async function assertRefused({ gate }, commands = stateChanging) {
  for (const commandName of commands)
    await assert.rejects(() => gate(commandName), /Refusing grait/, commandName);
}

export async function assertWarns({ gate, warnings }) {
  for (const commandName of readOnly) {
    warnings.length = 0;
    await assert.doesNotReject(() => gate(commandName), commandName);
    assert.ok(
      warnings.some((message) => /outdated CLI/.test(message)),
      `${commandName} warns about an outdated CLI`,
    );
  }
}

export function assertUpdateCommand(message, requiredVersion) {
  assert.ok(
    message.includes(`npm install --global --ignore-scripts @rodush/grait@${requiredVersion}`),
    "the diagnostic names the global update command",
  );
  assert.doesNotMatch(message, /npm run (orchestrator|github)/);
}

export const minimum = "5.2.0";

const minimumField = /graitMinCliVersion/;

/** Merges a manifest change into the remote default branch and returns the new tip. */
export function commitManifestOnRemote(f, mainVersion, extra) {
  return commitFile(f.remote, "package.json", formatPackageManifest(mainVersion, extra));
}

export async function createRemoteWithMinimum(t, graitMinCliVersion = minimum) {
  const f = await createSourceRemote(t);
  f.tip = await commitManifestOnRemote(f, version, { graitMinCliVersion });
  return f;
}

export async function assertMinimumRejected(t, f, extra) {
  await commitManifestOnRemote(f, version, extra);
  const { gate, warnings } = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.release,
  });
  for (const commandName of stateChanging)
    await assert.rejects(() => gate(commandName), minimumField, commandName);
  for (const commandName of readOnly) {
    warnings.length = 0;
    await assert.doesNotReject(() => gate(commandName), commandName);
    assert.match(warnings.join("\n"), minimumField, commandName);
  }
}
