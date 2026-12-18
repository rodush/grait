import assert from "node:assert/strict";
import { test } from "node:test";
import { pinnedValidationWorkflow } from "../src/installer.mjs";
import {
  revision,
  version,
  rolloutSection,
  workflowNpmOptions,
  shellBlocks,
} from "./helpers/registry-rollout-guidance.mjs";

test("the generated required check honors the adopter's npm release-age policy", () => {
  const workflow = pinnedValidationWorkflow(revision, version);
  assert.ok(workflow.includes(`--package='@rodush/grait@${version}'`));
  assert.doesNotMatch(workflow, /min-release-age|--before[= ]|npm_config_before|NPM_CONFIG_/i);
  assert.doesNotMatch(workflow, /working-directory|--prefix|--userconfig|\.npmrc/);
});

test("registry rollout verifies the exact release under the adopter's npm policy before upgrading", async () => {
  const section = await rolloutSection();
  assert.match(
    section,
    /min-release-age/,
    "rollout must name the adopter's npm release-age setting",
  );
  const verification = shellBlocks(section).find(
    ({ code }) => code.includes("npm exec") && code.includes("--package='@rodush/grait@"),
  );
  assert.ok(verification, "rollout must show an npm exec command that resolves the exact release");
  for (const option of workflowNpmOptions())
    assert.ok(
      verification.code.includes(option),
      `eligibility check must use the generated workflow's npm option ${option}`,
    );
  assert.match(
    section.slice(0, verification.index),
    /(checkout|repository root|repository directory|project directory)/i,
    "rollout must run the eligibility check from the adopter checkout so its .npmrc applies",
  );
  const firstUpgrade = section.search(/grait upgrade/);
  assert.ok(
    firstUpgrade === -1 || verification.index < firstUpgrade,
    "eligibility check must come before previewing or applying the upgrade",
  );
});

test("registry rollout keeps the historical pin until the release is eligible and preserves the age gate", async () => {
  const section = await rolloutSection();
  assert.match(
    section,
    /historical[^.]*until[^.]*eligible|until[^.]*eligible[^.]*historical/i,
    "rollout must keep the historical Git pin in use until the exact release is eligible",
  );
  assert.match(
    section,
    /(do not|don't|never)[^.]*(lower|bypass|override|disable|remove|reduce)[^.]*(release.age|min-release-age|age gate)/i,
    "rollout must tell adopters to preserve their npm release-age policy",
  );
  assert.doesNotMatch(section, /min-release-age=0|--min-release-age|--before[= ]/);
});
