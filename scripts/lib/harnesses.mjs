import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { stringify as stringifyToml } from "smol-toml";
import { validateConfig } from "./policy.mjs";
import { nativeRoleFields, resolveRoleProfile, workflowRoles } from "./role-profiles.mjs";
import {
  AGENT_ROOTS,
  EXECUTION_MODE,
  HARNESS,
  REPOSITORY_FILES,
  SKILL_ROOTS,
  WORKFLOW_CONFIG_FILE,
  WORKFLOW_ROLES,
} from "./constants.mjs";
import { skillPath } from "./naming.mjs";

/** Repository-relative directory of the shared skill sources. */
const SOURCE_SKILL_ROOT = "automation/skills";
const skillRoots = Object.values(SKILL_ROOTS);

/**
 * Validates the configured agent definitions.
 * @param {Array<object>} definitions Agent definitions from automation/agents.json.
 * @returns {Array<object>} Validated definitions.
 * @throws {Error} If definitions do not provide exactly one valid local agent per role.
 */
export function validateAgentDefinitions(definitions) {
  if (!Array.isArray(definitions) || definitions.length !== workflowRoles.length)
    throw new Error("Define exactly one agent for each workflow role");
  const names = new Set();
  const foundRoles = new Set();
  for (const agent of definitions) {
    if (
      Object.keys(agent).some(
        (key) => !["role", "name", "description", "skill", "execution"].includes(key),
      )
    )
      throw new Error("Agent definitions cannot override model, permissions, or harness settings");
    if (!workflowRoles.includes(agent.role) || foundRoles.has(agent.role))
      throw new Error("Unknown or duplicate agent role");
    if (!/^grait-[a-z0-9-]+$/.test(agent.name) || agent.name.length >= 64 || names.has(agent.name))
      throw new Error("Invalid or duplicate agent name");
    if (
      agent.skill !== agent.name ||
      typeof agent.description !== "string" ||
      !agent.description.trim()
    )
      throw new Error("Each agent needs a matching skill and description");
    if (agent.execution !== EXECUTION_MODE)
      throw new Error("Every role must run in the user's local harness");
    names.add(agent.name);
    foundRoles.add(agent.role);
  }
  return definitions;
}

/**
 * Loads a skill definition from its canonical source.
 * @param {string} text Skill document content.
 * @param {string} expectedName Required skill name.
 * @returns {{metadata: object, body: string}} Parsed skill metadata and instructions.
 */
export function readSkill(text, expectedName) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new Error(`Missing skill frontmatter for ${expectedName}`);
  const metadata = parse(match[1]);
  if (
    metadata.name !== expectedName ||
    typeof metadata.description !== "string" ||
    !metadata.description.trim()
  )
    throw new Error(`Invalid skill metadata for ${expectedName}`);
  return { metadata, body: match[2].trimStart() };
}

/**
 * Renders the Codex configuration for the selected project.
 * @param {string} template Codex configuration template.
 * @param {object} config Validated workflow configuration.
 * @returns {string} Rendered Codex configuration.
 */
export function renderCodexConfig(template, config) {
  const setting = /^max_concurrent_threads_per_session = \d+$/m;
  if (!setting.test(template)) throw new Error("Codex template must define its worker limit");
  let rendered = template.replace(
    setting,
    `max_concurrent_threads_per_session = ${config.maxConcurrentWorkers}`,
  );
  if (config.engine === HARNESS.CODEX) {
    const profile = config.roleProfiles?.codex?.orchestrator ?? {};
    for (const [key, value] of Object.entries(nativeRoleFields(HARNESS.CODEX, profile))) {
      const keySetting = new RegExp(`^([ \t]*${key}[ \t]*=[ \t]*).*$`, "m");
      if (!keySetting.test(rendered)) throw new Error(`Codex template must define ${key}`);
      rendered = rendered.replace(keySetting, (_line, prefix) => prefix + JSON.stringify(value));
    }
  }
  return rendered;
}

/**
 * Generates the native harness adapter files.
 * @param {string} root Repository root containing the canonical configuration and skills.
 * @returns {Promise<Map<string, string>>} Generated adapter paths and contents.
 */
export async function generateHarnessFiles(root) {
  const definitions = validateAgentDefinitions(
    JSON.parse(await readFile(join(root, REPOSITORY_FILES.AGENT_DEFINITIONS), "utf8")),
  );
  const config = validateConfig(
    JSON.parse(await readFile(join(root, WORKFLOW_CONFIG_FILE), "utf8")),
  );
  const files = new Map();
  files.set(
    REPOSITORY_FILES.CODEX_CONFIG,
    renderCodexConfig(await readFile(join(root, REPOSITORY_FILES.CODEX_TEMPLATE), "utf8"), config),
  );
  files.set(
    REPOSITORY_FILES.COPILOT_INSTRUCTIONS,
    `# Shared repository instructions\n\nRead \`${REPOSITORY_FILES.AGENTS_INSTRUCTIONS}\`, \`docs/coding-guidelines.md\`, and \`docs/workflow.md\` before working. The shared skill and role catalog is in \`docs/agents.md\`; native adapters are generated from \`automation/skills/\` and \`${REPOSITORY_FILES.AGENT_DEFINITIONS}\`. All agents run in this user-owned harness.\n\nFor PR review, also read \`docs/review-guidelines.md\`. Evaluate the exact PR head locally without executing untrusted code in the credentialed session; publish findings and formal decisions through the separate GitHub reviewer identity. Humans merge and release.\n`,
  );
  for (const agent of definitions) {
    const source = skillPath(SOURCE_SKILL_ROOT, agent.skill);
    const text = await readFile(join(root, source), "utf8");
    readSkill(text, agent.skill);
    for (const directory of skillRoots) files.set(skillPath(directory, agent.skill), text);
    /**
     * Extracts the supported fields from an agent role definition.
     * @param {string} engine Native harness identifier.
     * @returns {object} Native role settings.
     */
    const roleFields = (engine) =>
      nativeRoleFields(engine, resolveRoleProfile(config, engine, agent.role));
    const instructions = `Read ${REPOSITORY_FILES.AGENTS_INSTRUCTIONS} and apply the ${agent.skill} skill at ${source}. All AI roles run in this user-owned harness, using its native login and subscription. Follow docs/worktrees.md: separate unrelated tasks from the orchestrator; the tester and implementer for one issue take sequential exclusive ownership of the SAME branch and worktree at the committed handoff SHA. Never start their stages concurrently or silently branch a handoff from the default branch. Inherit harness permissions; a role grants no additional authority. Run orchestrator and github commands with the installed \`grait\` CLI, as described in docs/grait-development.md (CLI entry points).\n`;
    files.set(
      `${AGENT_ROOTS[HARNESS.CODEX]}/${agent.name}.toml`,
      `# Generated from ${REPOSITORY_FILES.AGENT_DEFINITIONS}; run npm run harness:generate.\n${stringifyToml({ name: agent.name, description: agent.description, developer_instructions: instructions, ...roleFields(HARNESS.CODEX) })}`,
    );
    const body = `<!-- Generated from ${REPOSITORY_FILES.AGENT_DEFINITIONS}; run npm run harness:generate. -->\n\n${instructions}`;
    files.set(
      `${AGENT_ROOTS[HARNESS.CLAUDE]}/${agent.name}.md`,
      `---\n${stringify({ name: agent.name, description: agent.description, ...([WORKFLOW_ROLES.TRIAGE, WORKFLOW_ROLES.REVIEW].includes(agent.role) ? { isolation: "worktree" } : {}), skills: [agent.skill], ...roleFields(HARNESS.CLAUDE) })}---\n\n${body}`,
    );
    files.set(
      `${AGENT_ROOTS[HARNESS.COPILOT]}/${agent.name}.agent.md`,
      `---\n${stringify({ name: agent.name, description: agent.description, "include-custom-instructions": true, ...roleFields(HARNESS.COPILOT) })}---\n\n${body}`,
    );
  }
  return files;
}
