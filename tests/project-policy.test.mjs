import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  loadPolicyGenerator,
  convertArtifactsToObject,
  assertTriageLifecycle,
} from "./helpers/project-policy.mjs";

const start = "<!-- grait:policy:start version=0.1.0 -->";
const end = "<!-- grait:policy:end -->";
const integrations = {
  codex: [".agents/skills/grait-orchestrator/SKILL.md", ".codex/config.toml"],
  claude: ["CLAUDE.md", ".claude/skills/grait-orchestrator/SKILL.md"],
  copilot: [".github/copilot-instructions.md", ".github/agents/grait-orchestrator.agent.md"],
};

for (const harness of Object.keys(integrations)) {
  test(`project policy generates only the selected ${harness} integration`, async () => {
    const generate = await loadPolicyGenerator();
    const files = convertArtifactsToObject(
      await generate({
        harness,
        version: "0.1.0",
        project: { name: "Orchard", context: "Kotlin project; run ./gradlew test from mobile/." },
      }),
    );
    assert.equal(typeof files["AGENTS.md"], "string");
    assert.ok(files["AGENTS.md"].includes(start));
    assert.ok(files["AGENTS.md"].includes(end));
    assert.match(files["AGENTS.md"], /Orchard/);
    assert.match(files["AGENTS.md"], /Kotlin project; run \.\/gradlew test from mobile\//);
    for (const path of integrations[harness]) assert.equal(typeof files[path], "string", path);
    for (const [other, paths] of Object.entries(integrations)) {
      if (other === harness) continue;
      for (const path of paths) assert.equal(files[path], undefined, path);
    }
    const output = Object.values(files).join("\n");
    assert.match(output, /grait orchestrator/);
    for (const role of ["orchestrator", "triage", "test", "implement", "review", "fix"])
      assert.ok(output.includes(`grait-${role}`), `Missing selected-harness ${role} role`);
    assert.doesNotMatch(output, /npm run (?:orchestrator|github|harness:generate|check)/);
    assert.doesNotMatch(output, /scripts\/(?:orchestrator|github|harnesses)\.mjs/);
    assert.doesNotMatch(output, /tests\/\*\.test\.mjs|GRAIT development|npm run bundle/);
    assert.equal(files["package.json"], undefined);
    assert.equal(files["package-lock.json"], undefined);
  });

  test(`project policy preserves existing ${harness} instructions and repeats stably`, async () => {
    const generate = await loadPolicyGenerator();
    const existing = {
      "AGENTS.md": "# Orchard rules\n\nPreserve public API compatibility.\n",
      [integrations[harness][0]]:
        "# Local conventions\n\nUse our established application commands.\n",
      [integrations[harness][1]]:
        harness === "codex"
          ? 'model = "custom-model"\n\n[projects."/work/orchard"]\ntrust_level = "trusted"\n'
          : "# Additional local guidance\n\nKeep review notes concise.\n",
      "mobile/build.gradle.kts": 'plugins { kotlin("jvm") }\n',
      "package.json": '{"name":"existing-application","scripts":{"test":"app-test"}}\n',
    };
    const before = structuredClone(existing);
    const options = { harness, version: "0.1.0", project: { name: "Orchard" }, existing };
    const files = convertArtifactsToObject(await generate(options));
    assert.deepEqual(existing, before, "generation must not mutate caller-owned content");
    for (const path of ["AGENTS.md", ...integrations[harness]]) {
      assert.ok(files[path].includes(before[path]), `${path} lost user-owned content`);
    }
    const repeated = convertArtifactsToObject(
      await generate({ ...options, existing: { ...existing, ...files } }),
    );
    assert.deepEqual(repeated, files);
    assert.equal((files["AGENTS.md"].match(/grait:policy:start/g) || []).length, 1);
    assert.equal(files["mobile/build.gradle.kts"], undefined);
    assert.equal(files["package.json"], undefined);
  });
}

test("project policy includes the canonical shared engineering rules", async () => {
  const generate = await loadPolicyGenerator();
  const canonicalUrl = new URL("../automation/policy/shared.md", import.meta.url);
  const canonical = (await readFile(canonicalUrl, "utf8")).trim();
  assert.ok(canonical.length > 100);
  const files = convertArtifactsToObject(await generate({ harness: "codex", version: "0.1.0" }));
  assert.ok(files["AGENTS.md"].includes(canonical));
  for (const rule of [
    /human/i,
    /merge/i,
    /release/i,
    /issue/i,
    /dependenc/i,
    /review/i,
    /tester/i,
    /implementer/i,
    /credential|secret/i,
    /(?:five|5)/i,
    /readiness|ready/i,
    /priority|prioriti|before.*(?:new|claim)/i,
    /separate|independent/i,
    /(?:ten|10)|bounded/i,
  ]) {
    assert.match(canonical, rule);
  }
});

test("triage lifecycle distinguishes Ready capacity from a worker confirmed to have stopped", () => {
  const background = "Run triage in the background alongside implementation.";
  const assessment =
    "When an assessment is returned, request that the harness stop the triage agent.";
  const readyCapacity = "When a claim frees a Ready slot, replenish Ready from Backlog.";
  assert.throws(
    () =>
      assertTriageLifecycle(
        `${background} ${assessment} ${readyCapacity} Keep counting the triage worker.`,
        "policy",
      ),
    /must stop the triage agent and release its worker slot/,
  );
  assert.throws(
    () =>
      assertTriageLifecycle(
        `${background} ${assessment} Release its worker slot immediately.`,
        "policy",
      ),
    /must confirm that the triage agent has stopped or already completed/,
  );
  assert.doesNotThrow(() =>
    assertTriageLifecycle(
      `${background} ${assessment} Release its worker slot only after it has stopped or already completed.`,
      "policy",
    ),
  );
});

test("repository orchestrator instructions and operator docs explain background triage and worker release", async () => {
  for (const destination of [
    "automation/skills/grait-orchestrator/SKILL.md",
    ".agents/skills/grait-orchestrator/SKILL.md",
    ".claude/skills/grait-orchestrator/SKILL.md",
    ".github/skills/grait-orchestrator/SKILL.md",
    "docs/operations.md",
  ]) {
    const instructions = await readFile(new URL(`../${destination}`, import.meta.url), "utf8");
    assertTriageLifecycle(instructions, destination);
  }
});

test("installed orchestrator instructions explain background triage and worker release for each harness", async () => {
  const generate = await loadPolicyGenerator();
  for (const [harness, root] of [
    ["codex", ".agents"],
    ["claude", ".claude"],
    ["copilot", ".github"],
  ]) {
    const files = convertArtifactsToObject(await generate({ harness, version: "0.1.0" }));
    const destination = `${root}/skills/grait-orchestrator/SKILL.md`;
    assertTriageLifecycle(files[destination], destination);
  }
});

test("project policy rejects malformed or duplicate managed policy boundaries", async () => {
  const generate = await loadPolicyGenerator();
  for (const agents of [
    `${start}\nInterrupted managed text\n`,
    `${end}\nUser text\n`,
    `${start}\nA\n${end}\n${start}\nB\n${end}\n`,
    `${end}\nReversed\n${start}\n`,
  ]) {
    await assert.rejects(async () => {
      await generate({ harness: "codex", version: "0.1.0", existing: { "AGENTS.md": agents } });
    });
  }
});

test("project policy rejects unsupported harnesses and unsafe version markers", async () => {
  const generate = await loadPolicyGenerator();
  await assert.rejects(async () => {
    await generate({ harness: "unknown", version: "0.1.0" });
  });
  await assert.rejects(async () => {
    await generate({ harness: "codex", version: "0.1.0 -->\nInjected unmanaged text" });
  });
});
