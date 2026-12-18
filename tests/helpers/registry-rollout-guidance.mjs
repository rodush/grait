import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pinnedValidationWorkflow } from "../../src/installer.mjs";

const installationGuide = new URL("../../docs/installation.md", import.meta.url);

export const revision = "0123456789abcdef0123456789abcdef01234567";

export const version = "9.8.7";

/** Returns the existing-adopter registry rollout section of the installation guide. */
export async function rolloutSection() {
  const guide = await readFile(installationGuide, "utf8");
  const heading = guide.match(/^#{2,4} [^\n]*Git-pinned[^\n]*registry[^\n]*$/m);
  assert.ok(heading, "installation guide lacks the Git-pinned workflow registry rollout section");
  const rest = guide.slice(heading.index + heading[0].length);
  const end = rest.search(/^#{1,3} /m);
  return end === -1 ? rest : rest.slice(0, end);
}

/** Returns the npm options the generated required check uses to resolve the exact release. */
export function workflowNpmOptions() {
  const workflow = pinnedValidationWorkflow(revision, version);
  const command = workflow.match(/npm exec ([^\n]*?) -- grait validate/);
  assert.ok(command, "generated workflow does not run grait through npm exec");
  return command[1].split(/\s+/).filter((option) => !option.startsWith("--package="));
}

/** Returns the shell code blocks of a Markdown fragment. */
export function shellBlocks(markdown) {
  return [...markdown.matchAll(/```(?:sh|bash|shell)\n([\s\S]*?)```/g)].map((match) => ({
    code: match[1],
    index: match.index,
  }));
}
