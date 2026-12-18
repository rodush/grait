import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { createScratchDirectory } from "./files.mjs";
import { commitFile, configureGitIdentity, runGitCommand } from "./git.mjs";
import {
  cloneSourceTarget,
  createRemoteWithMinimum,
  loadPackagedGate,
  stateChanging,
  readOnly,
} from "./packaged-freshness.mjs";

const WORKFLOW_CONFIG_FILE = "workflow.config.json";
const TRACKED_FILE = "package.json";
const BELOW_MINIMUM_VERSION = "5.1.9";
const REGISTRY_FREE_HEADING = /^If npm does not have/m;
const INDENTED_LINE = /^\s+\S/;
const DOCUMENTED_BLOCK = /```sh\n((?:(?!```)[\s\S])*?)```/g;
const DOCUMENTED_MARKERS = ["pack-package.mjs", "npm install --global"];
const SCRIPT_TIMEOUT_MS = 20_000;
const STUBBED_PROGRAMS = ["npm", "node"];
const STUB_SOURCE = `#!/bin/sh
step="$(basename "$0") $*"
echo "$step" >> "$STUB_LOG"
if [ -n "$STUB_FAIL_STEP" ]; then case "$step" in "$STUB_FAIL_STEP"*) exit 1 ;; esac; fi
`;

export const buildSteps = ["npm ci", "npm run bundle", "node scripts/pack-package.mjs"];
export const installStep = "npm install";
export const dirtyChanges = {
  "an uncommitted change": (checkout) => appendFile(join(checkout, TRACKED_FILE), "\nchanged\n"),
  "an untracked file": (checkout) => writeFile(join(checkout, "untracked.txt"), "new\n"),
};

/**
 * Collects the registry-free commands printed in a refusal and in a read-only warning.
 * The gate fixture writes an untracked workflow configuration; it is committed afterwards so the returned checkout is clean.
 */
export async function capturePrintedCommands(t) {
  const f = await createRemoteWithMinimum(t);
  const root = cloneSourceTarget(f);
  const { gate, warnings } = await loadPackagedGate(t, f, root, {
    revision: f.release,
    runningVersion: BELOW_MINIMUM_VERSION,
  });
  const refusal = await gate(stateChanging[0]).then(
    () => assert.fail("the outdated CLI is refused"),
    (error) => error.message,
  );
  await gate(readOnly[0]);
  runGitCommand(root, "add", "--", WORKFLOW_CONFIG_FILE);
  runGitCommand(root, "commit", "--quiet", "-m", "Track the workflow configuration");
  return { checkout: root, sources: { refusal, warning: warnings.join("\n") } };
}

export const extractPrintedCommands = (text) => {
  const heading = REGISTRY_FREE_HEADING.exec(text);
  assert.ok(heading, "the text introduces the registry-free commands");
  return text
    .slice(heading.index)
    .split("\n")
    .slice(1)
    .filter((line) => INDENTED_LINE.test(line))
    .join("\n");
};

/** Reads the documented build-from-main block that installs a packed tarball. */
export async function readDocumentedCommands() {
  const text = await readFile(new URL("../../docs/grait-development.md", import.meta.url), "utf8");
  const block = [...text.matchAll(DOCUMENTED_BLOCK)]
    .map(([, body]) => body)
    .find((body) => DOCUMENTED_MARKERS.every((marker) => body.includes(marker)));
  assert.ok(block, "the development guide documents the registry-free commands");
  return block;
}

/** Creates a clean checkout with one tracked file. */
export async function createCleanCheckout(t) {
  const directory = await createScratchDirectory(t, "grait-registry-free-");
  const checkout = join(directory, "checkout");
  await mkdir(checkout);
  runGitCommand(checkout, "init", "--quiet", "--initial-branch=main");
  configureGitIdentity(checkout, "Install Test");
  await commitFile(checkout, TRACKED_FILE, "{}\n");
  return checkout;
}

/**
 * Runs pasted shell commands in a checkout with npm and node replaced by recording stubs.
 * @returns {Promise<string[]>} The recorded program invocations in order.
 */
export async function runCommandsWithStubs(t, checkout, commands, failStep = "") {
  const directory = await createScratchDirectory(t, "grait-install-stubs-");
  const bin = join(directory, "bin");
  const log = join(directory, "steps.log");
  await mkdir(bin);
  await writeFile(log, "");
  for (const program of STUBBED_PROGRAMS) {
    await writeFile(join(bin, program), STUB_SOURCE);
    await chmod(join(bin, program), 0o755);
  }
  const result = spawnSync("sh", ["-c", commands], {
    cwd: checkout,
    encoding: "utf8",
    timeout: SCRIPT_TIMEOUT_MS,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      STUB_LOG: log,
      STUB_FAIL_STEP: failStep,
    },
  });
  assert.ifError(result.error);
  return (await readFile(log, "utf8")).split("\n").filter(Boolean);
}

export const assertRanNoBuildOrInstall = (steps) =>
  assert.deepEqual(steps, [], "nothing is built or installed from a tree with changes");

export const assertInstalledAfterBuild = (steps) => {
  assert.equal(steps.length, buildSteps.length + 1, steps.join("\n"));
  buildSteps.forEach((step, index) => assert.ok(steps[index].startsWith(step), steps[index]));
  assert.ok(steps.at(-1).startsWith(installStep), steps.at(-1));
};

export const assertNotInstalled = (steps) =>
  assert.ok(
    !steps.some((step) => step.startsWith(installStep)),
    `the global install does not run after a failed step:\n${steps.join("\n")}`,
  );
