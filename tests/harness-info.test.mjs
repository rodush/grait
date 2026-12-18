import test from "node:test";
import assert from "node:assert/strict";
import { SUPPORTED_HARNESSES, WORKFLOW_ROLES } from "../scripts/lib/constants.mjs";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  assertProjectUnchanged,
  createInstalledProject,
  findLinesMentioning,
  listManagedRoots,
  recordActivation,
  recordPublishingApps,
} from "./helpers/harness-switch-fixture.mjs";

await ensureBuiltCLI();

const configuredImplementProfile = { model: "gpt-5-codex", reasoning: "low" };
const configuredReviewProfile = { model: "gpt-5-review" };
const notReadyPattern = /not (?:ready|authenticated|logged in)|unauthenticated/i;
const notAvailablePattern = /not (?:available|installed|found)|unavailable|missing/i;

test("harness info summarizes the installed harness, supported harnesses, readiness, role profiles, and managed paths", async (t) => {
  const project = await createInstalledProject(t, { harness: "codex" });
  await project.updateWorkflowConfig((config) => {
    config.roleProfiles = {
      codex: {
        [WORKFLOW_ROLES.IMPLEMENT]: configuredImplementProfile,
        [WORKFLOW_ROLES.REVIEW]: configuredReviewProfile,
      },
    };
  });

  const info = project.runGrait(["harness", "info"]);

  assert.equal(info.status, 0, info.output);
  assert.match(info.output, /harness[^\n]*\bcodex\b/i, "Show the selected harness");
  for (const harness of SUPPORTED_HARNESSES)
    assert.match(info.output, new RegExp(`\\b${harness}\\b`), `List ${harness} as supported`);
  assert.match(info.output, /\bready\b/i, "Report that the harness CLI is available and ready");
  assert.doesNotMatch(info.output, notReadyPattern);
  assert.doesNotMatch(info.output, notAvailablePattern);
  for (const role of Object.values(WORKFLOW_ROLES))
    assert.ok(
      findLinesMentioning(info.output, [role]).length > 0,
      `Show the resolved profile of the ${role} role`,
    );
  assert.ok(
    findLinesMentioning(info.output, [
      WORKFLOW_ROLES.IMPLEMENT,
      configuredImplementProfile.model,
      configuredImplementProfile.reasoning,
    ]).length > 0,
    "Show the configured model and reasoning effort beside the implement role",
  );
  assert.ok(
    findLinesMentioning(info.output, [WORKFLOW_ROLES.REVIEW, configuredReviewProfile.model])
      .length > 0,
    "Show the configured model beside the review role",
  );
  for (const managedRoot of [...listManagedRoots("codex"), "AGENTS.md"])
    assert.ok(info.output.includes(managedRoot), `Show the managed path ${managedRoot}`);
});

for (const harness of ["claude", "copilot"]) {
  test(`harness info reports the ${harness} installation`, async (t) => {
    const project = await createInstalledProject(t, { harness });

    const info = project.runGrait(["harness", "info"]);

    assert.equal(info.status, 0, info.output);
    assert.match(info.output, new RegExp(`harness[^\\n]*\\b${harness}\\b`, "i"));
    for (const managedRoot of listManagedRoots(harness))
      assert.ok(info.output.includes(managedRoot), `Show the managed path ${managedRoot}`);
  });
}

test("harness info is read-only, including with recorded Apps and activation", async (t) => {
  const project = await createInstalledProject(t, { harness: "claude" });
  await recordPublishingApps(project);
  await recordActivation(project);
  const before = await project.snapshotProject();

  const info = project.runGrait(["harness", "info"]);

  assert.equal(info.status, 0, info.output);
  await assertProjectUnchanged(project, before, "Inspecting the harness writes nothing");
});

test("harness info reports a signed-out harness CLI as not ready without failing", async (t) => {
  const project = await createInstalledProject(t, {
    harness: "claude",
    harnessStates: { claude: "unauthenticated" },
  });

  const info = project.runGrait(["harness", "info"]);

  assert.equal(info.status, 0, info.output);
  assert.match(info.output, notReadyPattern);
});

test("harness info reports a missing harness CLI as not available without failing", async (t) => {
  const project = await createInstalledProject(t, {
    harness: "copilot",
    harnessStates: { copilot: "unavailable" },
  });

  const info = project.runGrait(["harness", "info"]);

  assert.equal(info.status, 0, info.output);
  assert.match(info.output, notAvailablePattern);
});

test("the top-level help lists the harness command group", async (t) => {
  const project = await createInstalledProject(t);

  const help = project.runGrait(["--help"]);

  assert.equal(help.status, 0, help.output);
  assert.match(help.output, /^\s+harness\s+\S/m);
});
