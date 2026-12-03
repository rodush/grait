import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const source = fileURLToPath(new URL("../", import.meta.url));
const workflowSource = await readFile(join(source, ".github/workflows/ci.yml"), "utf8");
const workflow = parse(workflowSource);
const validation = workflow.jobs.validate;
const requiredCommands = ["bundle:check", "check", "format:check", "lint:md", "test"];

const npmProbe = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");
const { setTimeout } = require("node:timers/promises");

(async () => {
  const [operation, script] = process.argv.slice(2);
  if (operation === "ci" || operation === "install") return;
  const command = operation === "run" ? script : operation;
  const check = command === "test:ci" ? "test" : command;
  if (!${JSON.stringify(requiredCommands)}.includes(check)) {
    const result = spawnSync(process.env.VALIDATION_PROBE_NPM, process.argv.slice(2), {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.signal) process.kill(process.pid, result.signal);
    process.exitCode = result.status;
    return;
  }
  const log = process.env.VALIDATION_PROBE_LOG;
  const record = (event) => appendFileSync(log, check + " " + event + "\\n");
  record("start");

  // Give the first command within each shell step time to observe a peer.
  // Sequential steps and failed or interrupted probes still finish promptly.
  if (!process.env.VALIDATION_PROBE_FAIL && !process.env.VALIDATION_PROBE_CANCEL) {
    const offset = Number(process.env.VALIDATION_PROBE_OFFSET);
    const starts = () => readFileSync(log, "utf8").slice(offset).match(/ start$/gm).length;
    const deadline = Date.now() + 2_000;
    while (starts() < 2 && Date.now() < deadline) await setTimeout(10);
  }

  record("finish");
  if (check === process.env.VALIDATION_PROBE_FAIL) process.exitCode = 23;
  if (check === process.env.VALIDATION_PROBE_CANCEL) process.kill(process.pid, "SIGTERM");
})();
`;

/** Run the actual post-checkout shell steps with an offline npm that records the command lifecycle. */
async function runValidation(t, faults = {}) {
  const root = await mkdtemp(join(tmpdir(), "grait-validation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = join(root, "events");
  await writeFile(probe, "");
  await writeFile(join(root, "npm"), npmProbe, { mode: 0o755 });
  const npm = spawnSync("bash", ["-c", "command -v npm"], { encoding: "utf8" });
  assert.ifError(npm.error);
  assert.equal(npm.status, 0, npm.stderr);
  const env = {
    PATH: [root, process.env.PATH].join(delimiter),
    HOME: root,
    VALIDATION_PROBE_LOG: probe,
    VALIDATION_PROBE_NPM: npm.stdout.trim(),
    ...faults,
  };

  let failure;
  for (const step of validation.steps.filter(({ run }) => run)) {
    const offset = (await readFile(probe, "utf8")).length;
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      cwd: source,
      env: { ...env, VALIDATION_PROBE_OFFSET: String(offset) },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(result.error);
    if (result.status !== 0 || result.signal) {
      failure = result;
      break;
    }
  }

  return {
    failure,
    events: (await readFile(probe, "utf8")).trim().split("\n"),
  };
}

test("source CI completes the existing validation checks with overlapping execution", async (t) => {
  const { events, failure } = await runValidation(t);
  assert.equal(failure, undefined, failure?.stderr);
  for (const event of ["start", "finish"]) {
    assert.deepEqual(
      events
        .filter((entry) => entry.endsWith(" " + event))
        .map((entry) => entry.split(" ")[0])
        .sort(),
      requiredCommands,
    );
  }
  let active = 0;
  let overlapping = false;
  for (const entry of events) {
    active += entry.endsWith(" start") ? 1 : -1;
    if (active > 1) overlapping = true;
  }
  assert.ok(overlapping, "At least two independent validation checks must overlap");
});

test("source CI exposes stock npm script invocations to legacy migration", () => {
  assert.match(
    workflowSource,
    /^[ \t]*-[ \t]*run:[ \t]+npm[ \t]+(?:run[ \t]+)?test(?=[ \t\r\n]|$)/m,
    "The stock workflow must retain a conventional npm test step",
  );
  const commands = validation.steps.map(({ run }) => run).filter(Boolean);
  assert.ok(
    commands.some((command) => /^npm[ \t]+(?:run[ \t]+)?test(?=[ \t]|$)/.test(command.trim())),
    "The conventional npm test step must run as part of required validation",
  );
  const invoked = new Set(
    Array.from(
      commands.join("\n").matchAll(/\bnpm[ \t]+run(?:-script)?[ \t]+([\w:.-]+)/g),
      ([, name]) => name,
    ),
  );
  for (const name of requiredCommands.filter((name) => name !== "test")) {
    assert.ok(invoked.has(name), `Legacy migration must be able to identify npm run ${name}`);
  }
});

test("source validation fails when a required command fails or is interrupted", async (t) => {
  for (const fault of ["VALIDATION_PROBE_FAIL", "VALIDATION_PROBE_CANCEL"]) {
    const { events, failure } = await runValidation(t, { [fault]: "lint:md" });
    assert.ok(events.includes("lint:md start"), "The injected check must run");
    assert.ok(failure, "A failed or interrupted required command must fail its validation job");
  }
});

test("source CI preserves the validation checks and their event-specific source revisions", () => {
  const { matrix } = validation.strategy;
  assert.match(matrix.validation, /github\.event_name\s*==\s*'pull_request'/);
  for (const name of ["Template validation", "Candidate validation", "Branch validation"])
    assert.ok(matrix.validation.includes(name));
  assert.match(validation.name, /matrix\.validation\.name/);
  const checkout = validation.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
  assert.match(
    checkout?.with?.ref,
    /matrix\.validation\.name\s*==\s*'Candidate validation'\s*&&\s*github\.event\.pull_request\.head\.sha\s*\|\|\s*github\.sha/,
  );
});

test("both registry jobs require successful validation of the commit being published", () => {
  assert.ok(!validation.if, "Required validation cannot skip an eligible publishing event");
  assert.ok(!validation["continue-on-error"]);
  for (const step of validation.steps) {
    assert.ok(!step.if || /^\s*(?:\$\{\{\s*)?success\(\)\s*(?:\}\})?\s*$/.test(step.if));
    assert.ok(!step["continue-on-error"]);
  }
  const publishers = Object.values(workflow.jobs).filter(
    ({ permissions }) => permissions?.packages === "write" || permissions?.["id-token"] === "write",
  );
  assert.equal(publishers.length, 2);
  for (const publisher of publishers) {
    assert.ok([publisher.needs].flat().includes("validate"));
    // GitHub Actions applies success() to job conditions unless a status
    // function overrides it. An explicit success() keeps the same protection.
    assert.doesNotMatch(publisher.if, /\b(?:always|cancelled|failure)\s*\(/);
    const checkout = publisher.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
    assert.match(checkout?.with?.ref, /github\.sha/);
  }
});
