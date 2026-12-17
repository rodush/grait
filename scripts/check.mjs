import { readFile, readdir, stat } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { parse } from "yaml";
import { parse as parseToml } from "smol-toml";
import { conventionalTitle, validateConfig } from "./lib/policy.mjs";
import { renderCodexConfig } from "./lib/harnesses.mjs";
import { checkRepositoryCliForms } from "./lib/cli-form.mjs";
import { releaseGateFailures } from "./lib/release-gate.mjs";
import { REPOSITORY_FILES, WORKFLOW_CONFIG_FILE } from "./lib/constants.mjs";

const failures = [];
/**
 * Records a validation failure when the supplied condition is false.
 * @param {boolean} condition - Condition that must be true.
 * @param {string} message - Failure description.
 * @returns {void} Appends the failure when the condition is false.
 */
const assert = (condition, message) => {
  if (!condition) failures.push(message);
};
const config = validateConfig(JSON.parse(await readFile(WORKFLOW_CONFIG_FILE, "utf8")));
const npmrc = await readFile(".npmrc", "utf8");
assert(/^min-release-age=3$/m.test(npmrc), "npm packages must mature for at least three days");
assert(/^engine-strict=true$/m.test(npmrc), "npm must enforce engine support for the age gate");
assert(/^ignore-scripts=true$/m.test(npmrc), "Dependency install scripts must stay disabled");
const codexText = await readFile(REPOSITORY_FILES.CODEX_TEMPLATE, "utf8");
const codex = parseToml(codexText);
const installedCodex = await readFile(REPOSITORY_FILES.CODEX_CONFIG, "utf8").catch((error) => {
  if (error.code === "ENOENT") return null;
  throw error;
});
if (installedCodex !== null)
  assert(
    installedCodex === renderCodexConfig(codexText, config),
    `Installed ${REPOSITORY_FILES.CODEX_CONFIG} must match the Codex template and configured worker limit`,
  );
assert(typeof codex.model === "string" && !!codex.model, "Codex needs an explicit model");
assert(
  codex.model_reasoning_effort === config.orchestrator.reasoning,
  "Codex reasoning must match the orchestrator default",
);
assert(
  codex.approval_policy === "on-request" && codex.sandbox_mode === "workspace-write",
  "Local Codex must preserve the selected approval and sandbox defaults",
);

/**
 * Collects files beneath the requested directory.
 * @param {string} directory - Directory to traverse.
 * @returns {Promise<string[]>} Paths of files beneath the directory.
 */
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (["node_modules", ".git", ".aws", ".agents", ".codex", ".cache"].includes(entry.name))
      continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await files(path)));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}

/**
 * Validates action references in the supplied workflow configuration.
 * @param {*} value - Parsed workflow data.
 * @param {string} path - Workflow path used in diagnostics.
 * @returns {void} Records a failure for each unpinned action reference.
 */
function inspectActions(value, path) {
  if (!value || typeof value !== "object") return;
  if (typeof value.uses === "string")
    assert(
      value.uses.startsWith("./") || /@[0-9a-f]{40}$/.test(value.uses),
      `Action must be SHA pinned: ${path}: ${value.uses}`,
    );
  for (const child of Object.values(value)) inspectActions(child, path);
}

for (const path of await files(".")) {
  const text = await readFile(path, "utf8");
  try {
    if (path.endsWith(".json")) JSON.parse(text);
    if (/\.ya?ml$/.test(path)) inspectActions(parse(text), path);
    if (path.endsWith(".md")) {
      if (text.startsWith("---\n")) parse(text.split("\n---")[0].slice(4));
      for (const match of text.matchAll(/\[[^\]]+\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
        const link = match[1].replace(/^<|>$/g, "");
        if (/^[a-z]+:|^#|^\$\{|^\//i.test(link)) continue;
        const target = decodeURIComponent(link.split("#")[0]);
        if (target)
          assert(
            await stat(resolve(dirname(path), target))
              .then(() => true)
              .catch(() => false),
            `Broken local link: ${path} -> ${link}`,
          );
      }
    }
  } catch (error) {
    failures.push(`${path}: ${error.message}`);
  }
}

for (const name of await readdir(REPOSITORY_FILES.WORKFLOWS_DIRECTORY)) {
  assert(
    [REPOSITORY_FILES.CI_WORKFLOW, "release.yml"].includes(name),
    `Only deterministic CI and operator release workflows belong in ${REPOSITORY_FILES.WORKFLOWS_DIRECTORY}: ${name}`,
  );
  if (!/\.ya?ml$/.test(name)) continue;
  const text = await readFile(`${REPOSITORY_FILES.WORKFLOWS_DIRECTORY}/${name}`, "utf8");
  assert(
    !/gh-aw|OPENAI_API_KEY|CODEX_API_KEY|ANTHROPIC_API_KEY|COPILOT_GITHUB_TOKEN/.test(text),
    `${name}: cloud agent execution and model credentials are not supported`,
  );
}
const eventPath = process.env.GITHUB_EVENT_PATH;
if (eventPath && process.env.GITHUB_EVENT_NAME === "pull_request") {
  const event = JSON.parse(await readFile(eventPath, "utf8"));
  assert(conventionalTitle(event.pull_request.title), "PR title must use Conventional Commits");
}
for (const finding of await checkRepositoryCliForms(".")) failures.push(finding.message);
if (config.controllerRepository)
  assert(config.humanOperators.length > 0, "Configured repositories require human operators");
failures.push(...(await releaseGateFailures(process.cwd())));
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    "Configuration, workflow boundaries, action pins, documentation links, and CLI forms passed.",
  );
