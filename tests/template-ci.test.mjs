import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

const workflowSource = await readFile(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const workflow = parse(workflowSource);
const validation = workflow.jobs.validate;
const repositoryChecks = ["bundle:check", "check", "format:check", "lint:md"];
const validationSteps = validation.steps.flatMap((step) => [step, ...(step.parallel ?? [])]);

test("source CI runs repository checks through one native parallel group after setup", () => {
  const groups = validation.steps.filter(({ parallel }) => Array.isArray(parallel));
  assert.equal(groups.length, 1, "GitHub Actions must schedule the independent checks");
  const [group] = groups;
  assert.deepEqual(
    group.parallel.map(({ run }) => run?.trim()).sort(),
    [...repositoryChecks.map((name) => `npm run ${name}`), "npm test"].sort(),
  );

  const installs = validationSteps.filter(({ run }) => /^npm\s+ci(?:\s|$)/.test(run?.trim()));
  assert.equal(installs.length, 1, "Validation should install dependencies once per job");
  assert.ok(
    validation.steps.includes(installs[0]) &&
      validation.steps.indexOf(installs[0]) < validation.steps.indexOf(group),
    "Dependency installation must finish before the parallel checks start",
  );
  const standaloneCommands = validation.steps.map(({ run }) => run).join("\n");
  const standaloneScripts = Array.from(
    standaloneCommands.matchAll(/\bnpm[ \t]+(?:(?:run(?:-script)?)[ \t]+([\w:.-]+)|(test)\b)/g),
    ([, script, lifecycle]) => script ?? lifecycle,
  );
  for (const name of [...repositoryChecks, "test"]) {
    assert.ok(
      !standaloneScripts.includes(name),
      `The npm ${name} check only runs in the parallel group`,
    );
  }
});

test("source CI exposes stock npm script invocations to legacy migration", () => {
  assert.match(
    workflowSource,
    /^[ \t]*-[ \t]*run:[ \t]+npm[ \t]+(?:run[ \t]+)?test(?=[ \t\r\n]|$)/m,
    "The stock workflow must retain a conventional npm test step",
  );
  assert.ok(
    validationSteps.some(({ run }) => /^npm[ \t]+(?:run[ \t]+)?test$/.test(run?.trim())),
    "The conventional npm test step must run as part of required validation",
  );
  const commands = validationSteps.map(({ run }) => run).join("\n");
  const invoked = new Set(
    Array.from(
      commands.matchAll(/\bnpm[ \t]+run(?:-script)?[ \t]+([\w:.-]+)/g),
      ([, name]) => name,
    ),
  );
  for (const name of repositoryChecks) {
    assert.ok(invoked.has(name), `Legacy migration must be able to identify npm run ${name}`);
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
  // Native parallel steps join before validation continues and propagate failures.
  for (const step of validationSteps) {
    assert.ok(!step.if || /^\s*(?:\$\{\{\s*)?success\(\)\s*(?:\}\})?\s*$/.test(step.if));
    assert.ok(!step["continue-on-error"]);
    assert.ok(!step.cancel);
  }
  const publishers = Object.values(workflow.jobs).filter(
    ({ permissions }) => permissions?.packages === "write" || permissions?.["id-token"] === "write",
  );
  assert.equal(publishers.length, 2);
  for (const publisher of publishers) {
    assert.ok([publisher.needs].flat().includes("validate"));
    assert.match(
      publisher.if,
      /(?:^|&&|\$\{\{)\s*needs\.validate\.result\s*==\s*'success'\s*(?:&&|\}\}|$)/,
      `${publisher.name} must explicitly require a successful validation job`,
    );
    assert.doesNotMatch(publisher.if, /\|\||\b(?:always|cancelled|failure)\s*\(/);
    assert.match(publisher.if, /github\.repository\s*==\s*'rodush\/grait'/);
    assert.match(publisher.if, /github\.event_name\s*==\s*'push'/);
    assert.match(publisher.if, /github\.ref\s*==\s*'refs\/heads\/main'/);
    const checkout = publisher.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
    assert.match(checkout?.with?.ref, /github\.sha/);
  }
});
