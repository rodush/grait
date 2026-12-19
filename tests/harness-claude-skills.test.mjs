import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parse } from "yaml";
import { generateHarnessFiles } from "../scripts/lib/harnesses.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const definitions = JSON.parse(
  await readFile(new URL("../automation/agents.json", import.meta.url), "utf8"),
);
const FRONTMATTER_PATTERN = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/;

test("each Claude role preloads exactly its own skill through skills frontmatter", async () => {
  const files = await generateHarnessFiles(root);
  for (const agent of definitions) {
    const [, frontmatterText] = files
      .get(`.claude/agents/${agent.name}.md`)
      .match(FRONTMATTER_PATTERN);
    assert.deepEqual(parse(frontmatterText).skills, [agent.skill], agent.name);
  }
});

test("Claude roles keep their instructions body and receive the full skill content", async () => {
  const files = await generateHarnessFiles(root);
  for (const agent of definitions) {
    const [, , body] = files.get(`.claude/agents/${agent.name}.md`).match(FRONTMATTER_PATTERN);
    assert.ok(body.includes(`automation/skills/${agent.skill}/SKILL.md`), agent.name);
    const skillText = files.get(`.claude/skills/${agent.skill}/SKILL.md`);
    assert.equal(
      skillText,
      await readFile(`${root}automation/skills/${agent.skill}/SKILL.md`, "utf8"),
    );
  }
});

test("Codex and Copilot role definitions do not gain a skills field", async () => {
  const files = await generateHarnessFiles(root);
  for (const agent of definitions) {
    const codex = parseToml(files.get(`.codex/agents/${agent.name}.toml`));
    assert.equal(Object.hasOwn(codex, "skills"), false, agent.name);
    const [, copilotFrontmatter] = files
      .get(`.github/agents/${agent.name}.agent.md`)
      .match(FRONTMATTER_PATTERN);
    assert.equal(Object.hasOwn(parse(copilotFrontmatter), "skills"), false, agent.name);
  }
});

test("committed Claude role definitions match the generator output", async () => {
  const files = await generateHarnessFiles(root);
  for (const agent of definitions) {
    const path = `.claude/agents/${agent.name}.md`;
    assert.equal(await readFile(`${root}${path}`, "utf8"), files.get(path), path);
  }
});
