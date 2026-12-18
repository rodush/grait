import test from "node:test";
import assert from "node:assert/strict";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  assertProjectUnchanged,
  createInstalledProject,
  gitRevisionOfRunningCli,
  recordActivation,
  reserveIssueLocally,
} from "./helpers/harness-switch-fixture.mjs";

await ensureBuiltCLI();

const mismatchedRevision = "d4".repeat(20);
const olderVersion = "0.0.1";
const reservedIssueNumber = 77;
const foreignManagedClaudeInstructions =
  "<!-- grait:policy:start version=9.9.9 -->\nForeign managed policy\n<!-- grait:policy:end -->\n";

const mismatches = [
  ["version", { recordedVersion: olderVersion }],
  ["Git revision", { recordedRevision: mismatchedRevision }],
];
const unreadyTargets = [
  ["codex", "unauthenticated", /log ?in|sign|subscription|authenticat/i],
  ["claude", "unauthenticated", /log ?in|sign|subscription|authenticat/i],
  ["claude", "unavailable", /install|available|not found|PATH/i],
  ["copilot", "unavailable", /install|available|not found|PATH/i],
];

for (const [kind, options] of mismatches)
  test(`a switch refuses a ${kind} that differs from the running package and points to grait upgrade`, async (t) => {
    const project = await createInstalledProject(t, options);
    const before = await project.snapshotProject();

    for (const mode of ["--plan", "--yes"]) {
      const refused = project.runGrait(["harness", "switch", "claude", mode]);

      assert.notEqual(refused.status, 0, refused.output);
      assert.match(refused.output, /grait upgrade/);
      await assertProjectUnchanged(project, before, `${mode} writes nothing on a mismatch`);
    }
  });

test("a switch refuses while an issue holds a local reservation, names it, and keeps the plan available", async (t) => {
  const project = await createInstalledProject(t);
  await reserveIssueLocally(project, reservedIssueNumber);
  const before = await project.snapshotProject();

  const plan = project.runGrait(["harness", "switch", "claude", "--plan"]);

  assert.match(
    plan.output,
    new RegExp(`\\b${reservedIssueNumber}\\b`),
    "The plan reports the blocker",
  );
  assert.match(plan.output, /reserv|claim/i);
  const refused = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.notEqual(refused.status, 0, refused.output);
  assert.match(refused.output, new RegExp(`\\b${reservedIssueNumber}\\b`));
  assert.match(refused.output, /reserv|claim/i);
  await assertProjectUnchanged(project, before, "An in-flight issue blocks every write");
});

test("a switch refuses an activated installation whose claims and reservations cannot be verified", async (t) => {
  const project = await createInstalledProject(t);
  await recordActivation(project);
  const before = await project.snapshotProject();

  const plan = project.runGrait(["harness", "switch", "claude", "--plan"]);

  assert.match(plan.output, /verif/i, "The plan reports the blocker");
  const refused = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.notEqual(refused.status, 0, refused.output);
  assert.match(refused.output, /cannot[^\n]*verif|unable[^\n]*verif|could not[^\n]*verif/i);
  assert.match(refused.output, /claim|reservation|in-flight|work/i);
  await assertProjectUnchanged(project, before, "Unverifiable work blocks every write");
});

test("a switch refuses a checkout without an installation record and points to grait migrate", async (t) => {
  const project = await createInstalledProject(t);
  project.runGit("rm", "--quiet", ".grait/installation.json");
  const before = await project.snapshotProject();

  for (const mode of ["--plan", "--yes"]) {
    const refused = project.runGrait(["harness", "switch", "claude", mode]);

    assert.notEqual(refused.status, 0, refused.output);
    assert.match(refused.output, /installation/i);
    assert.match(refused.output, /grait migrate/);
    await assertProjectUnchanged(project, before, `${mode} writes nothing without a record`);
  }
});

test("a switch reports a target file that already holds unrecorded managed policy before writing", async (t) => {
  const project = await createInstalledProject(t, {
    userFiles: { "CLAUDE.md": foreignManagedClaudeInstructions },
  });
  const before = await project.snapshotProject();

  for (const mode of ["--plan", "--yes"]) {
    const refused = project.runGrait(["harness", "switch", "claude", mode]);

    assert.notEqual(refused.status, 0, refused.output);
    assert.match(refused.output, /CLAUDE\.md/);
    assert.match(refused.output, /conflict|unrecorded|managed/i);
    await assertProjectUnchanged(project, before, `${mode} writes nothing on a conflict`);
  }
});

test("a switch refuses to remove previous managed content that was edited by hand", async (t) => {
  const project = await createInstalledProject(t);
  const codexConfig = await project.readProjectFile(".codex/config.toml");
  await project.writeProjectFile(
    ".codex/config.toml",
    codexConfig.replace("GRAIT role instructions", "Hand-edited instructions"),
  );
  const before = await project.snapshotProject();

  const refused = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.notEqual(refused.status, 0, refused.output);
  assert.match(refused.output, /\.codex\/config\.toml/);
  assert.match(refused.output, /drift|edited|conflict/i);
  await assertProjectUnchanged(project, before, "Hand-edited managed content blocks every write");
});

for (const [target, state, pattern] of unreadyTargets)
  test(`a switch refuses a ${state} ${target} CLI before writing`, async (t) => {
    const harnessStates = { [target]: state };
    const project = await createInstalledProject(t, {
      harness: target === "codex" ? "claude" : "codex",
      harnessStates,
    });
    const before = await project.snapshotProject();

    const refused = project.runGrait(["harness", "switch", target, "--yes"]);

    assert.notEqual(refused.status, 0, refused.output);
    assert.match(refused.output, new RegExp(target, "i"));
    assert.match(refused.output, pattern);
    await assertProjectUnchanged(project, before, "An unready target writes nothing");
  });

test("only the target harness has to be ready to switch", async (t) => {
  const project = await createInstalledProject(t, {
    harness: "codex",
    harnessStates: { codex: "unavailable" },
  });

  const applied = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.equal(applied.status, 0, applied.output);
  assert.equal((await project.readInstallationRecord()).harness, "claude");
});

test("a switch accepts only a supported harness name and takes no revision", async (t) => {
  const project = await createInstalledProject(t);
  const before = await project.snapshotProject();

  const unsupported = project.runGrait(["harness", "switch", "gemini", "--yes"]);
  const missing = project.runGrait(["harness", "switch", "--yes"]);
  const withRevision = project.runGrait([
    "harness",
    "switch",
    "claude",
    "--revision",
    gitRevisionOfRunningCli,
    "--yes",
  ]);

  for (const refused of [unsupported, missing, withRevision])
    assert.notEqual(refused.status, 0, refused.output);
  for (const harness of ["codex", "claude", "copilot"]) {
    assert.match(unsupported.output, new RegExp(harness));
    assert.match(missing.output, new RegExp(harness));
  }
  await assertProjectUnchanged(project, before, "Invalid requests write nothing");
});
