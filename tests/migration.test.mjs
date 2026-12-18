import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import {
  adoptionArguments,
  adoptionGuide,
  applicationStacks,
  assertApplicationWorks,
  gitPinnedDistribution,
} from "./helpers/cli-adoption-fixture.mjs";
import {
  source,
  adoptingRepo,
  revision,
  installation,
  legacyRunner,
  legacyWorkflow,
  legacyDependency,
  codexSettings,
  application,
  createMigrationFixture,
  assertSuccess,
} from "./helpers/migration.mjs";

test("migration previews and applies verified template removals and a pinned installation", async (t) => {
  const f = await createMigrationFixture(t);
  const preview = f.migrate("--plan");
  assertSuccess(preview);
  assert.match(preview.output, /scripts\/setup\.mjs/);
  assert.match(preview.output, /\.github\/workflows\/ci\.yml/);
  assert.match(preview.output, /\.grait\/installation\.json/);
  assert.doesNotMatch(preview.output, /^(?:--- |[+]{3} |@@)|grait:policy:start/m);
  assert.match(preview.output, /\bmigrat(?:e|ion)\b/i);
  assert.ok(preview.output.includes(f.run("--version").output.trim()));
  const workflowPin = new RegExp("(?:workflow|validation)[^\\n]*" + revision, "i");
  assert.match(preview.output, workflowPin);
  assert.match(preview.output, /\badd(?:ed|itions)?\b[\s\S]*\.grait\/installation\.json/i);
  assert.match(preview.output, /\bremov(?:e|ed|als)\b[\s\S]*scripts\/setup\.mjs/i);

  const patch = f.migrate("--plan", "--show-diff");
  assertSuccess(patch);
  assert.match(patch.output, /^@@/m);
  assert.match(patch.output, /^--- a\/scripts\/setup\.mjs\n[+]{3} \/dev\/null/m);
  assert.match(patch.output, workflowPin);
  assert.match(f.run("migrate", "--help").output, /--show-diff/);
  assert.equal(f.status(), "");
  assert.equal(f.exists(installation), false);
  await f.assertPreserved();

  const applied = f.migrate("--yes", "--show-diff");
  assertSuccess(applied);
  assert.match(applied.output, /^@@/m);
  assert.equal(f.exists(legacyRunner), false);
  assert.equal(f.exists(legacyWorkflow), false);
  assert.match(await f.read("AGENTS.md"), /grait:policy:start/);
  assert.match(await f.read(".github/workflows/grait.yml"), new RegExp(revision));
  const record = JSON.parse(await f.read(installation));
  assert.equal(record.revision, revision);
  assert.equal(record.repository, adoptingRepo);
  assert.equal(record.harness, "codex");
  assertSuccess(f.validate());
  await f.assertPreserved();
});

test("migration retains customized legacy files and files absent from the template pin", async (t) => {
  const customSettings = 'approval_policy = "never"\nsandbox_mode = "workspace-write"\n';
  const f = await createMigrationFixture(t, {
    customized: {
      "AGENTS.md": "# Application instructions\n\nRun python -m unittest.\n",
      "scripts/bootstrap.mjs": "export const projectBootstrap = true;\n",
      "scripts/project-helper.mjs": "export const projectHelper = true;\n",
      [legacyWorkflow]: "name: Customized application pipeline\non: [push]\njobs: {}\n",
      [codexSettings]: customSettings,
    },
  });
  const preview = f.migrate("--plan");
  assertSuccess(preview);
  assert.equal(f.status(), "");
  assert.equal(f.exists(legacyRunner), true);
  assert.equal(f.exists(installation), false);

  const applied = f.migrate("--yes");
  assertSuccess(applied);
  assert.doesNotMatch(applied.output, /^(?:--- |[+]{3} |@@)|grait:policy:start/m);
  assert.match(applied.output, /Retained legacy files that differ from the pinned template/i);
  assert.equal(f.exists(legacyRunner), false);
  assert.match(
    await f.read("AGENTS.md"),
    /^# Application instructions\n\nRun python -m unittest\.\n/,
  );
  assert.match(await f.read("AGENTS.md"), /grait:policy:start/);
  assert.ok((await f.read(codexSettings)).includes(customSettings));
  assertSuccess(f.validate());
  await f.assertPreserved();
});

for (const [mode, flags] of [
  ["the compact plan", []],
  ["the requested patch", ["--show-diff"]],
]) {
  test(`migration renders ${mode} after recovering an interrupted transaction`, async (t) => {
    const f = await createMigrationFixture(t);
    const interrupted = f.interruptMigration();
    assert.equal(
      interrupted.status,
      87,
      "Interrupt the real apply after writing installation metadata",
    );
    const partialInstallation = await f.read(installation);
    // The test owns the stopped process and can now clear its stale lock.
    await rm(join(f.target, ".git/grait-setup/lock"));
    const status = f.status();
    const preview = f.migrate("--plan");
    assertSuccess(preview);
    assert.match(preview.output, /interrupted migration needs recovery/i);
    assert.equal(f.status(), status, "Preview leaves recovery to the confirmation path");
    assert.equal(await f.read(installation), partialInstallation);

    const applied = f.migrate("--yes", ...flags);
    assertSuccess(applied);
    assert.match(applied.output, new RegExp("(?:workflow|validation)[^\\n]*" + revision, "i"));
    assert.match(applied.output, /scripts\/setup\.mjs/);
    if (flags.length) assert.match(applied.output, /^@@/m);
    else assert.doesNotMatch(applied.output, /^(?:--- |[+]{3} |@@)|grait:policy:start/m);
    assert.equal(f.exists(legacyRunner), false);
    assertSuccess(f.validate());
    await f.assertPreserved();
  });
}

test("migration preserves a retained CI command or rejects the migration before changing artifacts", async (t) => {
  const f = await createMigrationFixture(t, {
    customized: {
      "package.json":
        JSON.stringify({
          name: "app",
          scripts: { check: `node ${legacyDependency}` },
        }) + "\n",
      ".github/workflows/application.yml":
        "name: Application\non: [push]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run check\n",
    },
  });
  assertSuccess(f.checkApplication());

  const result = f.migrate("--yes");
  if (result.status === 0) {
    assertSuccess(f.checkApplication());
    assertSuccess(f.validate());
  } else {
    assert.match(result.output, /scripts\/lib\/entrypoint\.mjs|npm run check/i);
    assert.equal(f.status(), "");
    assert.equal(f.exists(installation), false);
    assertSuccess(f.checkApplication());
  }
  await f.assertPreserved();
});

test("migration preserves existing Codex settings that match the template", async (t) => {
  const f = await createMigrationFixture(t);
  const before = await f.read(codexSettings);

  assertSuccess(f.migrate("--yes"));
  const after = await f.read(codexSettings);
  assert.ok(after.includes(before), "The migrated config retains the existing Codex settings");
  assert.match(after, /grait:policy:start/);
  assertSuccess(f.validate());
});

test("migration refuses to preview a full target SHA without verified package pin metadata", async (t) => {
  const f = await createMigrationFixture(t, { verifiedPackage: false });
  const preview = f.migrate("--plan");

  assert.notEqual(
    preview.status,
    0,
    "A supplied full SHA cannot establish the running package pin",
  );
  assert.match(preview.output, /could not|cannot|unable|missing/i);
  assert.match(preview.output, /revision|package.*pin|lockfile/i);
  assert.equal(f.status(), "");
  assert.equal(f.exists(installation), false);
  await f.assertPreserved();
});

test("migration keeps the script used relative to a retained CI working directory", async (t) => {
  const f = await createMigrationFixture(t, {
    customized: {
      ".github/workflows/application.yml": `name: Application CI
on: [push]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - working-directory: ${dirname(legacyDependency)}
        run: node ${basename(legacyDependency)}
`,
    },
  });
  assertSuccess(f.runFromScriptsDirectory());

  const result = f.migrate("--yes");
  if (result.status === 0) {
    assert.equal(f.exists(legacyDependency), true, "The retained workflow still has its script");
    assertSuccess(f.validate());
  } else {
    assert.match(result.output, /application\.yml|entrypoint\.mjs/i);
    assert.equal(f.status(), "");
    assert.equal(f.exists(installation), false);
  }
  assertSuccess(f.runFromScriptsDirectory());
  await f.assertPreserved();
});

test("migration keeps application tests invoked by stock CI or stops before changing artifacts", async (t) => {
  const f = await createMigrationFixture(t, {
    stockWorkflow: true,
    customized: {
      "package.json":
        JSON.stringify({
          name: "app",
          scripts: { test: "node --test app/application.test.mjs" },
        }) + "\n",
      "app/application.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";

test("application check", () => assert.equal(process.version.startsWith("v"), true));
`,
    },
  });
  const invokesNpmTest = (workflow) => /^\s*-\s*run:\s*npm\s+(?:run\s+)?test\b/m.test(workflow);
  assert.ok(invokesNpmTest(await f.read(legacyWorkflow)));
  assertSuccess(f.testApplication());

  const result = f.migrate("--yes");
  if (result.status === 0) {
    assert.ok((await f.workflows()).some(invokesNpmTest), "Application tests still run in CI");
    assertSuccess(f.validate());
  } else {
    assert.match(result.output, /ci\.yml|application\s+(?:ci|workflow)/i);
    assert.match(result.output, /npm\s+(?:run\s+)?test|test\s+script|application\s+tests?/i);
    assert.equal(f.status(), "");
    assert.equal(f.exists(installation), false);
  }
  assertSuccess(f.testApplication());
  await f.assertPreserved();
});

test("migration protects application tests selected by the unmodified template test command", async (t) => {
  const applicationTest = "tests/project-behavior.test.mjs";
  const f = await createMigrationFixture(t, {
    stockWorkflow: true,
    customized: {
      "package.json": await readFile(join(source, "package.json"), "utf8"),
      [applicationTest]: `import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("runs project behavior from the inherited test glob", async () => {
  const program = await readFile(new URL("../app/main.py", import.meta.url), "utf8");
  assert.equal(program.trim(), "print('app')");
});
`,
    },
  });
  const invokesNpmTest = (workflow) => /^\s*-\s*run:\s*npm\s+(?:run\s+)?test\b/m.test(workflow);
  assert.ok(invokesNpmTest(await f.read(legacyWorkflow)));
  const before = f.testApplication();
  assertSuccess(before);
  assert.match(before.output, /runs project behavior from the inherited test glob/);

  const result = f.migrate("--yes");
  if (result.status === 0) {
    const invokesApplicationTest = (workflow) =>
      invokesNpmTest(workflow) ||
      /^\s*-\s*run:\s*node\s+--test\b[^\r\n]*tests\/(?:project-behavior|\*)\.test\.mjs\b/m.test(
        workflow,
      );
    assert.ok(
      (await f.workflows()).some(invokesApplicationTest),
      "Application tests reached by the inherited command still run in CI",
    );
    assertSuccess(f.validate());
  } else {
    assert.match(result.output, /ci\.yml|application\s+(?:ci|workflow)/i);
    assert.match(result.output, /npm\s+(?:run\s+)?test|tests\/project-behavior\.test\.mjs/i);
    assert.equal(f.status(), "");
    assert.equal(f.exists(installation), false);
  }
  const after = f.testApplication();
  assertSuccess(after);
  assert.match(after.output, /runs project behavior from the inherited test glob/);
  await f.assertPreserved();
});

for (const [stackName, stack] of Object.entries(applicationStacks)) {
  test(`Git-pinned CLI migrates the ${stackName} and preserves its application checks`, async (t) => {
    const distribution = await gitPinnedDistribution(t);
    const f = await createMigrationFixture(t, { distribution, stack });
    const values = {
      GIT_PIN: distribution.initial,
      TEMPLATE_SHA: f.legacyRevision,
    };
    const guide = await adoptionGuide();
    await assertApplicationWorks(f.target, stack, distribution.env);

    assertSuccess(f.run(...adoptionArguments(guide, "migration preview", values)));
    assert.equal(f.status(), "");
    assert.equal(f.exists(installation), false);
    assertSuccess(f.run(...adoptionArguments(guide, "migration apply", values)));
    const record = JSON.parse(await f.read(installation));
    assert.equal(record.revision, distribution.initial);
    assert.match(await f.read(".github/workflows/grait.yml"), new RegExp(distribution.initial));
    assertSuccess(f.validate());
    await f.assertPreserved();

    await assertApplicationWorks(f.target, stack, distribution.env);
    for (const path of [
      legacyRunner,
      legacyDependency,
      legacyWorkflow,
      "scripts/bootstrap.mjs",
      "scripts/check.mjs",
      "automation/agents.json",
      "node_modules",
      ".npmrc",
    ])
      assert.equal(f.exists(path), false, path);
    if (!stack.files["package.json"])
      for (const path of ["package.json", "package-lock.json"])
        assert.equal(f.exists(path), false, path);
  });
}
