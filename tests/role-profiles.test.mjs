import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateConfig } from "../scripts/lib/policy.mjs";
import { generateProjectArtifacts } from "../src/project-policy.mjs";
import {
  root,
  roles,
  nativeFields,
  artifactPath,
  checkProfile,
  profilesFor,
  createTemplateFixture,
} from "./helpers/role-profiles.mjs";

const base = JSON.parse(await readFile(new URL("workflow.config.json", root), "utf8"));
const engines = Object.keys(nativeFields);

const roleProfiles = Object.fromEntries(engines.map((engine) => [engine, profilesFor(engine)]));

for (const engine of engines) {
  test(`template applies independent ${engine} role profiles only to the selected harness`, async (t) => {
    const generate = await createTemplateFixture(t);
    const defaultFiles = await generate({ ...base, engine });
    const configuredFiles = await generate({ ...base, engine, roleProfiles });
    for (const role of roles) {
      const path = artifactPath(engine, role);
      checkProfile(engine, role, configuredFiles.get(path), roleProfiles[engine][role]);
      for (const other of engines.filter((name) => name !== engine)) {
        const inactivePath = artifactPath(other, role);
        assert.equal(configuredFiles.get(inactivePath), defaultFiles.get(inactivePath));
      }
    }
  });

  test(`packaged ${engine} policy without configuration leaves native settings to the harness`, async () => {
    const files = await generateProjectArtifacts({ harness: engine, version: "0.1.0" });
    for (const role of roles) checkProfile(engine, role, files[artifactPath(engine, role)]);
  });

  test(`packaged policy writes ${engine} role profiles in the selected native agent format`, async () => {
    const files = await generateProjectArtifacts({
      harness: engine,
      version: "0.1.0",
      config: { ...base, engine, roleProfiles },
    });
    for (const role of roles) {
      const path = artifactPath(engine, role);
      checkProfile(engine, role, files[path], roleProfiles[engine][role]);
      for (const other of engines.filter((name) => name !== engine))
        assert.equal(files[artifactPath(other, role)], undefined);
    }
  });
}

test("missing role fields inherit legacy settings and documented defaults independently", async (t) => {
  const generate = await createTemplateFixture(t);
  const config = structuredClone(base);
  config.engine = "codex";
  config.orchestrator.reasoning = "low";
  config.tdd.profiles.tester = { model: "legacy-tester-model", reasoning: "high" };
  config.tdd.profiles.implementer = { model: "legacy-implementer-model", reasoning: "medium" };
  config.roleProfiles = {
    codex: {
      orchestrator: { reasoning: "medium" },
      test: { model: null, reasoning: null },
      implement: { model: "configured-implementer-model" },
      review: { model: "configured-reviewer-model" },
      fix: { reasoning: "xhigh" },
    },
  };
  const files = await generate(config);
  for (const [role, expected] of Object.entries({
    orchestrator: { reasoning: "medium" },
    triage: {},
    test: { model: "legacy-tester-model", reasoning: "high" },
    implement: { model: "configured-implementer-model", reasoning: "medium" },
    review: { model: "configured-reviewer-model", reasoning: "high" },
    fix: { model: "legacy-implementer-model", reasoning: "xhigh" },
  })) {
    checkProfile("codex", role, files.get(artifactPath("codex", role)), expected);
  }
});

test("configured packaged policy inherits missing role fields without changing user-owned role settings", async () => {
  const config = structuredClone(base);
  config.engine = "codex";
  config.tdd.profiles.implementer = { model: "legacy-implementer-model", reasoning: "medium" };
  config.roleProfiles = {
    codex: {
      implement: { reasoning: "xhigh" },
      review: { model: "configured-reviewer-model" },
      triage: { model: "configured-triage-model", reasoning: "low" },
    },
  };
  const path = artifactPath("codex", "triage");
  const userRole =
    'name = "grait-triage"\nmodel = "local-triage-model"\nmodel_reasoning_effort = "high"\n';
  const files = await generateProjectArtifacts({
    harness: "codex",
    version: "0.1.0",
    config,
    existing: { [path]: userRole },
  });
  assert.ok(files[path].startsWith(userRole));
  checkProfile("codex", "triage", files[path], { model: "local-triage-model", reasoning: "high" });
  checkProfile("codex", "implement", files[artifactPath("codex", "implement")], {
    model: "legacy-implementer-model",
    reasoning: "xhigh",
  });
  checkProfile("codex", "review", files[artifactPath("codex", "review")], {
    model: "configured-reviewer-model",
    reasoning: "high",
  });
});

test("workflow validation rejects invalid role-profile entries even for inactive harnesses", () => {
  for (const invalid of [
    [],
    { unknown: { test: { model: "test-model" } } },
    { codex: { tester: { reasoning: "high" } } },
    { codex: { review: { permission: "write" } } },
    { codex: { review: { model: " " } } },
    { codex: { review: { model: 42 } } },
    { claude: { review: { reasoning: "ultra" } } },
    { copilot: { review: { reasoning: "minimal" } } },
    { copilot: { review: { model: "provider/private-model" } } },
  ]) {
    assert.throws(
      () => validateConfig({ ...base, engine: "codex", roleProfiles: invalid }),
      undefined,
      JSON.stringify(invalid),
    );
  }
  assert.doesNotThrow(() => validateConfig({ ...base, roleProfiles }));
});
