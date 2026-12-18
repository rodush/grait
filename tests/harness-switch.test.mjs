import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { hasPolicyMarker } from "../scripts/lib/naming.mjs";
import {
  AGENT_ROOTS,
  INSTALLATION_FILE,
  REPOSITORY_FILES,
  SKILL_ROOTS,
  SUPPORTED_HARNESSES,
  WORKFLOW_CONFIG_FILE,
  WORKFLOW_ROLES,
} from "../scripts/lib/constants.mjs";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  applicationFileContent,
  applicationFilePath,
  assertProjectUnchanged,
  assertSwitchedToFreshInstallation,
  createInstalledProject,
  listHarnessSpecificPaths,
  makeDirectoryReadOnly,
  makeDirectoryWritable,
  parsePlanPathGroups,
  recordPublishingApps,
} from "./helpers/harness-switch-fixture.mjs";

await ensureBuiltCLI();

const harnessPairs = SUPPORTED_HARNESSES.flatMap((from) =>
  SUPPORTED_HARNESSES.filter((to) => to !== from).map((to) => [from, to]),
);
const userInstructionsNote = "\n## Project note\n\nRetain the local deployment procedure.\n";
const userClaudeNotes = "# Claude notes\n\nPrefer small commits in this repository.\n";
const userCodexSetting = 'model = "project-model"\n\n';
const userCustomSkillPath = `${SKILL_ROOTS.codex}/project-skill/SKILL.md`;
const userCustomSkill =
  "---\nname: project-skill\ndescription: Project-owned skill\n---\n\nUse it.\n";
const userClaudeSettingsPath = ".claude/settings.json";
const userClaudeSettings = '{ "permissions": { "allow": [] } }\n';
const followUpGuidance = [/grait activate/, /commit|pull request|\bPR\b/i, /new[^\n]*session/i];
const implementerClaudeProfile = { model: "claude-sonnet-4-5", reasoning: "high" };

for (const [from, to] of harnessPairs)
  test(`switching from ${from} to ${to} regenerates the target harness files and drops the previous ones`, async (t) => {
    const project = await createInstalledProject(t, { harness: from });
    const head = project.runGit("rev-parse", "HEAD");

    const applied = project.runGrait(["harness", "switch", to, "--yes"]);

    assert.equal(applied.status, 0, applied.output);
    await assertSwitchedToFreshInstallation(project, from, to);
    assert.equal(
      project.runGit("rev-parse", "HEAD"),
      head,
      "The switch leaves committing to the operator",
    );
    for (const guidance of followUpGuidance) assert.match(applied.output, guidance);
    assert.equal(await project.readProjectFile(applicationFilePath), applicationFileContent);
  });

test("the plan names both harnesses and groups added, changed, and removed paths without writing", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  const before = await project.snapshotProject();
  const pathsByHarness = {
    codex: Object.keys(await project.planFreshInstallation("codex")),
    claude: Object.keys(await project.planFreshInstallation("claude")),
    copilot: Object.keys(await project.planFreshInstallation("copilot")),
  };

  const plan = project.runGrait(["harness", "switch", "claude", "--plan"]);

  assert.equal(plan.status, 0, plan.output);
  assert.match(
    plan.output,
    /current[^\n]*harness[^\n]*\bcodex\b|harness[^\n]*current[^\n]*\bcodex\b/i,
  );
  assert.match(
    plan.output,
    /target[^\n]*harness[^\n]*\bclaude\b|harness[^\n]*target[^\n]*\bclaude\b/i,
  );
  const groups = parsePlanPathGroups(plan.output);
  assert.deepEqual(groups.Added.sort(), listHarnessSpecificPaths("claude", pathsByHarness).sort());
  assert.deepEqual(groups.Removed.sort(), listHarnessSpecificPaths("codex", pathsByHarness).sort());
  for (const path of [WORKFLOW_CONFIG_FILE, INSTALLATION_FILE])
    assert.ok(groups.Changed.includes(path), `Report that ${path} changes`);
  assert.doesNotMatch(plan.output, /^(?:--- |[+]{3} |@@)/m, "A plan shows no patch by default");
  await assertProjectUnchanged(project, before, "A plan writes nothing");
});

test("--show-diff adds the artifact patch to a plan and to an applied switch", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  const before = await project.snapshotProject();

  const plan = project.runGrait(["harness", "switch", "claude", "--plan", "--show-diff"]);

  assert.equal(plan.status, 0, plan.output);
  assert.match(plan.output, /^@@/m);
  assert.match(plan.output, /^[+].*"engine": "claude"/m);
  assert.match(plan.output, /^-.*"engine": "codex"/m);
  await assertProjectUnchanged(project, before, "A detailed plan writes nothing");

  const applied = project.runGrait(["harness", "switch", "claude", "--yes", "--show-diff"]);

  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /^@@/m);
  assert.equal((await project.readInstallationRecord()).harness, "claude");
});

test("switching without --plan or --yes needs explicit confirmation and writes nothing", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  const before = await project.snapshotProject();

  const unconfirmed = project.runGrait(["harness", "switch", "claude"]);

  assert.notEqual(unconfirmed.status, 0);
  assert.match(unconfirmed.output, /--yes/);
  await assertProjectUnchanged(project, before, "An unconfirmed switch writes nothing");
  assert.notEqual(project.runGrait(["harness", "switch", "claude", "--plan", "--yes"]).status, 0);
  await assertProjectUnchanged(project, before, "Conflicting flags write nothing");
});

test("a switch changes only the harness and leaves bindings, Apps, maintainers, and project settings alone", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  await recordPublishingApps(project);
  await project.updateWorkflowConfig((config) => {
    config.maxConcurrentWorkers = 2;
    config.maxReady = 3;
    config.humanOperators = ["operator", "second-operator"];
  });
  const recordBefore = await project.readInstallationRecord();
  const configBefore = await project.readWorkflowConfig();
  const stateBefore = await project.readSetupState();

  const applied = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.equal(applied.status, 0, applied.output);
  const configAfter = await project.readWorkflowConfig();
  assert.equal(configAfter.engine, "claude");
  assert.deepEqual({ ...configAfter, engine: "codex" }, configBefore);
  const {
    harness: harnessBefore,
    artifacts: artifactsBefore,
    ...recordFieldsBefore
  } = recordBefore;
  const {
    harness: harnessAfter,
    artifacts: artifactsAfter,
    ...recordFieldsAfter
  } = await project.readInstallationRecord();
  assert.equal(harnessBefore, "codex");
  assert.equal(harnessAfter, "claude");
  assert.deepEqual(recordFieldsAfter, recordFieldsBefore);
  for (const path of ["AGENTS.md", ".github/CODEOWNERS", ".github/workflows/grait.yml"])
    assert.deepEqual(artifactsAfter[path], artifactsBefore[path], `Keep the ownership of ${path}`);
  const stateAfter = await project.readSetupState();
  assert.deepEqual(stateAfter.apps, stateBefore.apps);
  assert.deepEqual(stateAfter.project, stateBefore.project);
  assert.equal(stateAfter.artifactTransaction, undefined, "The transaction completes");
});

test("a switch keeps user-owned files and the user's text in shared files", async (t) => {
  const project = await createInstalledProject(t, {
    harness: "codex",
    userFiles: { [REPOSITORY_FILES.CLAUDE_INSTRUCTIONS]: userClaudeNotes },
  });
  const codexConfigPath = REPOSITORY_FILES.CODEX_CONFIG;
  await project.writeProjectFile(
    "AGENTS.md",
    `${await project.readProjectFile("AGENTS.md")}${userInstructionsNote}`,
  );
  await project.writeProjectFile(
    codexConfigPath,
    userCodexSetting + (await project.readProjectFile(codexConfigPath)),
  );
  await project.writeProjectFile(userCustomSkillPath, userCustomSkill);
  await project.writeProjectFile(userClaudeSettingsPath, userClaudeSettings);
  await project.writeProjectFile(
    ".github/CODEOWNERS",
    `/app/ @application-owner\n${await project.readProjectFile(".github/CODEOWNERS")}`,
  );

  const applied = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.equal(applied.status, 0, applied.output);
  const claudeInstructions = await project.readProjectFile(REPOSITORY_FILES.CLAUDE_INSTRUCTIONS);
  assert.ok(claudeInstructions.includes(userClaudeNotes), "Keep the existing CLAUDE.md text");
  assert.ok(hasPolicyMarker(claudeInstructions), "Add the managed section to CLAUDE.md");
  assert.ok((await project.readProjectFile("AGENTS.md")).endsWith(userInstructionsNote));
  const codexConfig = await project.readOptionalProjectFile(codexConfigPath);
  assert.ok(codexConfig?.includes(userCodexSetting.trim()), "Keep the user's Codex setting");
  assert.ok(!hasPolicyMarker(codexConfig), "Remove only the managed Codex section");
  assert.equal(await project.readProjectFile(userCustomSkillPath), userCustomSkill);
  assert.equal(await project.readProjectFile(userClaudeSettingsPath), userClaudeSettings);
  assert.ok(
    (await project.readProjectFile(".github/CODEOWNERS")).startsWith("/app/ @application-owner"),
  );
  assert.equal(await project.readProjectFile(applicationFilePath), applicationFileContent);
  assert.equal(project.runGrait(["validate"]).status, 0);

  const revert = project.runGrait(["harness", "switch", "codex", "--yes"]);

  assert.equal(revert.status, 0, revert.output);
  const restoredClaudeInstructions = await project.readOptionalProjectFile(
    REPOSITORY_FILES.CLAUDE_INSTRUCTIONS,
  );
  assert.ok(restoredClaudeInstructions?.includes(userClaudeNotes), "Keep CLAUDE.md user text");
  assert.ok(!hasPolicyMarker(restoredClaudeInstructions), "Remove the managed CLAUDE.md section");
  assert.ok((await project.readProjectFile("AGENTS.md")).endsWith(userInstructionsNote));
  assert.equal(await project.readProjectFile(userClaudeSettingsPath), userClaudeSettings);
  assert.equal(await project.readProjectFile(userCustomSkillPath), userCustomSkill);
  assert.equal(project.runGrait(["validate"]).status, 0);
});

test("role profiles configured for the target harness shape its generated role adapters", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  const codexProfiles = { [WORKFLOW_ROLES.IMPLEMENT]: { model: "gpt-5-codex", reasoning: "low" } };
  await project.updateWorkflowConfig((config) => {
    config.roleProfiles = {
      codex: codexProfiles,
      claude: { [WORKFLOW_ROLES.IMPLEMENT]: implementerClaudeProfile },
    };
  });

  const applied = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.equal(applied.status, 0, applied.output);
  const adapter = await project.readProjectFile(
    `${AGENT_ROOTS.claude}/grait-${WORKFLOW_ROLES.IMPLEMENT}.md`,
  );
  assert.match(adapter, new RegExp(`model: "${implementerClaudeProfile.model}"`));
  assert.match(adapter, new RegExp(`effort: "${implementerClaudeProfile.reasoning}"`));
  const config = await project.readWorkflowConfig();
  assert.deepEqual(config.roleProfiles.codex, codexProfiles, "Keep the other harness's profiles");
  assert.equal(project.runGrait(["validate"]).status, 0);
});

test("a role profile the target harness cannot use is reported with its path and accepted values before any write", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  await project.updateWorkflowConfig((config) => {
    config.tdd.profiles.tester.reasoning = "ultra";
  });
  const before = await project.snapshotProject();

  for (const mode of ["--plan", "--yes"]) {
    const refused = project.runGrait(["harness", "switch", "claude", mode]);

    assert.notEqual(refused.status, 0, `${mode} must not accept an unusable reasoning effort`);
    assert.match(refused.output, /tdd\.profiles/);
    assert.match(refused.output, /ultra/);
    assert.match(refused.output, /claude/i);
    assert.match(refused.output, /\bhigh\b/, "List the accepted reasoning efforts");
    await assertProjectUnchanged(project, before, "A rejected profile writes nothing");
  }
});

test("a provider-qualified model is reported as unusable for Copilot before any write", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  await project.updateWorkflowConfig((config) => {
    config.tdd.profiles.implementer.model = "openai/gpt-5";
  });
  const before = await project.snapshotProject();

  const refused = project.runGrait(["harness", "switch", "copilot", "--yes"]);

  assert.notEqual(refused.status, 0);
  assert.match(refused.output, /tdd\.profiles/);
  assert.match(refused.output, /openai\/gpt-5/);
  assert.match(refused.output, /copilot/i);
  await assertProjectUnchanged(project, before, "A rejected profile writes nothing");
});

test("selecting the installed harness changes nothing", async (t) => {
  const project = await createInstalledProject(t, { harness: "claude" });
  await recordPublishingApps(project);
  const before = await project.snapshotProject();

  for (const mode of ["--yes", "--plan"]) {
    const unchanged = project.runGrait(["harness", "switch", "claude", mode]);

    assert.equal(unchanged.status, 0, unchanged.output);
    assert.match(unchanged.output, /already/i);
    await assertProjectUnchanged(project, before, "A same-harness switch writes nothing");
  }
});

test("a switch interrupted partway is finished by retrying it", async (t) => {
  const project = await createInstalledProject(t, {
    harness: "codex",
    userFiles: { [userClaudeSettingsPath]: userClaudeSettings },
  });
  const claudeDirectory = join(project.projectRoot, ".claude");
  await makeDirectoryReadOnly(claudeDirectory);

  const interrupted = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.notEqual(interrupted.status, 0, "Writing into a read-only directory fails");
  await makeDirectoryWritable(claudeDirectory);

  const retried = project.runGrait(["harness", "switch", "claude", "--yes"]);

  assert.equal(retried.status, 0, retried.output);
  await assertSwitchedToFreshInstallation(project, "codex", "claude");
  assert.equal(await project.readProjectFile(userClaudeSettingsPath), userClaudeSettings);
  assert.equal((await project.readSetupState()).artifactTransaction, undefined);
});
