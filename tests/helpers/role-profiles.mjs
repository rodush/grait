import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { generateHarnessFiles } from "../../scripts/lib/harnesses.mjs";

export const root = new URL("../../", import.meta.url);

export const roles = ["orchestrator", "triage", "test", "implement", "review", "fix"];

export const nativeFields = {
  codex: { effort: "model_reasoning_effort", extended: "xhigh" },
  claude: { effort: "effort", extended: "max" },
  copilot: { effort: "reasoningEffort", extended: "xhigh" },
};

export function artifactPath(engine, role) {
  return {
    codex: `.codex/agents/grait-${role}.toml`,
    claude: `.claude/agents/grait-${role}.md`,
    copilot: `.github/agents/grait-${role}.agent.md`,
  }[engine];
}

function nativeAgent(engine, text) {
  if (engine === "codex") return parseToml(text);
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(frontmatter, "The agent must begin with native frontmatter");
  return parseYaml(frontmatter[1]);
}

export function checkProfile(engine, role, text, expected = {}) {
  assert.equal(typeof text, "string", `${engine} ${role} artifact`);
  const agent = nativeAgent(engine, text);
  assert.equal(agent.model, expected.model, `${engine} ${role} model`);
  for (const [provider, { effort }] of Object.entries(nativeFields)) {
    assert.equal(
      agent[effort],
      engine === provider ? expected.reasoning : undefined,
      `${engine} ${role} ${effort}`,
    );
  }
}

export function profilesFor(engine) {
  return Object.fromEntries(
    roles.map((role, index) => [
      role,
      {
        model: `${engine}-${role}-model`,
        reasoning: index % 2 === 0 ? "low" : nativeFields[engine].extended,
      },
    ]),
  );
}

export async function createTemplateFixture(t) {
  const path = await mkdtemp(join(tmpdir(), "grait-role-profiles-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  await Promise.all(
    ["automation", "config"].map((directory) =>
      cp(new URL(directory, root), join(path, directory), { recursive: true }),
    ),
  );
  return async (config) => {
    await writeFile(join(path, "workflow.config.json"), JSON.stringify(config));
    return generateHarnessFiles(path);
  };
}
