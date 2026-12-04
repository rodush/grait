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
const repositoryChecks = ["check", "format:check", "lint:md"];
const validationSteps = validation.steps.flatMap((step) => [step, ...(step.parallel ?? [])]);

test("source CI runs repository checks through one native parallel group after setup", () => {
  const groups = validation.steps.filter(({ parallel }) => Array.isArray(parallel));
  assert.equal(groups.length, 1, "GitHub Actions must schedule the independent checks");
  const [group] = groups;
  assert.deepEqual(
    group.parallel
      .map(({ run }) => run?.trim())
      .filter((command) => command !== "npm run bundle:check")
      .sort(),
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
  for (const step of validation.steps.flatMap(({ parallel }) => parallel ?? [])) {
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

test("CI builds the checked revision once before its checks and passes one tested archive to independent publishers", () => {
  const buildSteps = validationSteps.filter(({ run }) =>
    /^npm run bundle(?:[ \t]|$)/m.test(run?.trim() ?? ""),
  );
  assert.equal(
    buildSteps.length,
    1,
    "Each required validation job builds from its locked dependencies",
  );
  const [build] = buildSteps;
  const parallel = validation.steps.find(({ parallel }) => Array.isArray(parallel));
  assert.ok(validation.steps.includes(build), "The build must be a standalone prerequisite");
  assert.ok(validation.steps.indexOf(build) < validation.steps.indexOf(parallel));
  assert.ok(!build.if);
  assert.ok(!validationSteps.some(({ run }) => /(?:^|\n)npm run bundle:check\b/.test(run ?? "")));

  const upload = validation.steps.find(({ uses }) => /^actions\/upload-artifact@/.test(uses ?? ""));
  assert.ok(upload, "The validated build must hand its tested tarball to the publishers");
  assert.ok(validation.steps.indexOf(upload) > validation.steps.indexOf(parallel));
  assert.match(upload.if ?? "", /github\.event_name\s*==\s*'push'/);
  assert.match(upload.if ?? "", /github\.ref\s*==\s*'refs\/heads\/main'/);
  assert.notEqual(upload.with?.overwrite, true);

  const publishers = Object.values(workflow.jobs).filter(
    ({ permissions }) => permissions?.packages === "write" || permissions?.["id-token"] === "write",
  );
  const artifactSelections = [];
  for (const publisher of publishers) {
    const download = publisher.steps.find(({ uses }) =>
      /^actions\/download-artifact@/.test(uses ?? ""),
    );
    assert.ok(download, "A publisher must consume the validated workflow artifact");
    const selection = download.with?.name ?? download.with?.["artifact-ids"];
    const binding = /needs\.validate\.outputs\.([a-zA-Z0-9_-]+)/.exec(selection ?? "");
    assert.ok(
      binding && Object.hasOwn(validation.outputs ?? {}, binding[1]),
      "Failed-job retries use the original producing job's artifact identity",
    );
    artifactSelections.push(selection);
    const publish = publisher.steps.find(({ run }) => run?.includes("scripts/publish-package.mjs"));
    assert.match(publish?.run ?? "", /--tarball(?:=|\s)/);
    assert.ok(publisher.steps.indexOf(download) < publisher.steps.indexOf(publish));
    assert.ok(!publisher.steps.some(({ run }) => /\bnpm (?:run bundle|pack)\b/.test(run ?? "")));
  }
  assert.equal(new Set(artifactSelections).size, 1, "Both registries consume the same artifact");
});
