import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";

import { packageResource } from "./resources.mjs";
import { applyRoleFrontmatter } from "./role-frontmatter.mjs";
import {
  nativeRoleFields,
  resolveRoleProfile,
  validateRoleProfiles,
} from "../scripts/lib/role-profiles.mjs";
import {
  AGENT_ROOTS,
  HARNESS,
  HARNESS_CHOICES,
  REPOSITORY_FILES,
  SKILL_ROOTS,
  SUPPORTED_HARNESSES,
} from "../scripts/lib/constants.mjs";

const policyUrl = packageResource(REPOSITORY_FILES.SHARED_POLICY);
const roles = {
  orchestrator: {
    description: "Coordinate the Project queue and local specialist handoffs.",
    instructions: [
      "Inspect `grait orchestrator status`, resume existing claims, and prioritize Review. Select eligible Ready stories without waiting for the operator to name them. Use Project priorities, dependency order, then queue order. Honor the admission checks and claim independent stories while Project and worker slots are available, even when other claims are active. Report paused candidates and consider the next eligible story. Refresh the queue as capacity or eligibility changes.",
      "Replenish Ready from Backlog up to the configured maxReady in workflow.config.json (five by default). Run triage in the background alongside eligible implementation and review work. Use available slots in the shared maxConcurrentWorkers pool and continue dispatching eligible Ready stories while triage runs. Select Backlog candidates by Project priority, then queue order, accounting for assessments already underway.",
      "When an assessment is handed back, record it with `grait orchestrator ready --issue N --file PATH` and request that the harness stop or close its triage sub-agent as needed. Keep counting the triage worker against maxConcurrentWorkers while it is active or stopping, even when a claim frees a Ready slot. Release its worker slot only after the harness confirms that the agent has stopped or completed. Reuse that slot even if a confirmed completed thread remains visible.",
      "Keep blocked stories in Backlog. End the triage pass when Ready is full, no further candidate can become Ready, or a pause or capacity limit prevents further work. Recheck when a claim frees a Ready slot, a completed dependency changes eligibility, or a worker becomes available.",
      "Delegate triage, testing, implementation, review, and fixes to local specialists in explicitly assigned worktrees. Claim with `grait orchestrator claim --issue N` and prepare its worktree with `grait orchestrator worktree --issue N`. Recheck pause state, exact head, ownership, and capacity before every stage. Independently verify focused Red and Green with `grait orchestrator verify`. Publish finished changes with `grait github` while GitHub Actions runs full validation. Wait for the configured checks to pass on the current PR head using `grait github checks --pr N` before dispatching review. For a required check that completed with a failure on a claimed PR's exact Green head, use `grait orchestrator next --issue N --pr N --ci` from its worktree to start a tester-first correction. Submit independent reviews for the current PR head through `grait orchestrator review` using the separate reviewer identity. Synchronize confirmed merge state with `grait orchestrator sync`. Humans merge and release.",
    ].join("\n\n"),
  },
  triage: {
    description: "Assess issue scope, acceptance, validation, and native blockers.",
    instructions:
      "Inspect the current issue, discussion, related work, and native blocked-by relationships. Return readiness bound to the exact current issue title/body digest and actual blockers, with explicit scope, acceptance, validation, dependencies, and alignment checks. Return `ready: false` while any blocker remains incomplete or a material question remains unanswered. The orchestrator accepts the assessment using `grait orchestrator ready` and manages Project status.",
  },
  test: {
    description: "Write acceptance tests before implementation and hand off verified Red.",
    instructions:
      "Own only configured test paths in the assigned shared issue worktree. Write meaningful behavioral tests and commit them. Return exact baseline and test SHAs, acceptance digest, and expected stable failure IDs for independent Red verification. Never edit production. Relinquish ownership before the implementer starts. Give only the acceptance contract and explicitly public sanitized observations to implementation; keep test source and fixture internals private.",
  },
  implement: {
    description: "Implement accepted behavior after independent Red verification.",
    instructions:
      "Verify the accepted issue claim, assigned worktree, exact committed handoff, and exclusive ownership. Start only after independently verified Red. Own production paths only; never read, edit, delete, or rename tests or fixtures. Work from the acceptance contract and sanitized behavioral feedback. Complete scope and documentation, commit changes, then return exact SHA and validation for independent focused Green. Run local checks relevant to the accepted issue and leave full validation to GitHub Actions. If the test contract needs correction, commit allowed changes and return ownership to the tester with a concrete reason. Publish finished changes through `grait github` after Green.",
  },
  review: {
    description: "Independently review the exact pull request head.",
    instructions:
      "Read trusted project policy and current GitHub reviews and threads. Confirm required CI on the exact requested head with `grait github checks --pr N`. Inspect the exact requested head in a separate review worktree. Never execute contributor code in a credentialed session. Return stable finding IDs, severity, evidence, actionable corrections, and an APPROVE, REQUEST_CHANGES, or COMMENT decision. Have the orchestrator publish the structured review through `grait orchestrator review` using the separate reviewer identity, then verify the remote result. Verify fixes against the current head and retain original threads. Human approval, merge, and release remain human-only.",
  },
  fix: {
    description: "Address published findings within the existing issue and review loop.",
    instructions:
      "Read published findings and original review threads directly from GitHub. Stay within the existing issue claim and accepted fix scope. Use the accepted `grait orchestrator next` handoff, including `--ci` for a required check that failed on the exact Green head. Incremental fixes stay in Review and redesign reacquires capacity. Repeat tester-first ownership, independent Red, implementation, and independent Green with focused local checks. Use `grait github checks --pr N` for current CI results and inspect the relevant annotations or failing step excerpt. Own production only during implementation; never inspect test internals. Return finding IDs, exact committed head, and verification evidence for the original review threads. Stop at bounded-loop limits and leave human objections for humans.",
  },
};

/**
 * Requires a semantic version that can be embedded in policy markers.
 * @param {string} version Proposed policy version.
 * @returns {void}
 */
function validateVersion(version) {
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
  )
    throw new Error("Provide a safe semantic policy version");
}

/**
 * Replaces or inserts the managed policy block while preserving surrounding content.
 * @param {string} original Existing artifact content.
 * @param {string} body Text for the managed block.
 * @param {string} version Version written in the opening marker.
 * @param {object} [options={}] Managed marker and placement settings.
 * @param {boolean} [options.comment=false] Whether to use line-comment markers.
 * @param {boolean} [options.prepend=false] Whether to add a new block before existing content.
 * @returns {string} Artifact content with updated policy markers and text.
 */
function updateManaged(original, body, version, { comment = false, prepend = false } = {}) {
  const start = comment ? "# grait:policy:start version=" : "<!-- grait:policy:start version=";
  const end = comment ? "# grait:policy:end" : "<!-- grait:policy:end -->";
  const opening = comment ? `${start}${version}` : `${start}${version} -->`;
  const managed = `${opening}\n${body.trim()}\n${end}`;
  // Every recognized marker must belong to exactly one complete, ordered section.
  const markerCount = (original.match(/grait:policy:(?:start|end)/g) || []).length;
  if (!markerCount && prepend && original) return `${managed}\n\n${original}`;
  if (!markerCount)
    return `${original}${original && !original.endsWith("\n") ? "\n" : ""}${original ? "\n" : ""}${managed}\n`;
  const pattern = comment
    ? /^# grait:policy:start version=[^\r\n]+\r?\n[\s\S]*?^# grait:policy:end$/m
    : /<!-- grait:policy:start version=[^\r\n<>]+ -->\r?\n[\s\S]*?<!-- grait:policy:end -->/;
  const match = original.match(pattern);
  if (markerCount !== 2 || !match)
    throw new Error("Malformed or duplicate GRAIT managed policy boundaries");
  const before = original.slice(0, match.index);
  const after = original.slice(match.index + match[0].length);
  if (prepend && before) return `${managed}\n\n${before}${after}`;
  return before + managed + after;
}

/**
 * Builds the generated instructions for an agent role.
 * @param {string} role Role identifier.
 * @param {string} instructions Role-specific instructions.
 * @returns {string} Markdown instructions for the role.
 */
function roleBody(role, instructions) {
  return (
    "# GRAIT " +
    role +
    `\n\nRead \`${REPOSITORY_FILES.AGENTS_INSTRUCTIONS}\` and the project's own stack and command reference. ` +
    instructions +
    "\n\nUse the packaged `grait orchestrator` and `grait github` commands from the target repository. This role grants no additional permissions."
  );
}

/**
 * Serializes the role name and description as YAML frontmatter.
 * @param {string} name Generated role name.
 * @param {string} description Role description.
 * @returns {string} YAML frontmatter delimited for a Markdown file.
 */
function frontmatter(name, description) {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n`;
}

/**
 * Generates managed policy and role artifacts from supplied project inputs.
 * @param {object} options Project and harness inputs.
 * @param {"codex"|"claude"|"copilot"} options.harness Target harness.
 * @param {string} options.version Policy version written in managed markers.
 * @param {object} [options.project={}] Project title and instructions.
 * @param {string} [options.project.name] Project title.
 * @param {string} [options.project.context] Project instructions.
 * @param {Object.<string, string>} [options.existing={}] Existing content by artifact path.
 * @param {object} [options.config] Workflow configuration containing any role profiles.
 * @returns {Promise<Object.<string, string>>} Generated artifact text keyed by repository-relative path.
 */
export async function generateProjectArtifacts({
  harness,
  version,
  project = {},
  existing = {},
  config,
}) {
  if (!SUPPORTED_HARNESSES.includes(harness))
    throw new Error(`Choose a supported harness: ${HARNESS_CHOICES}`);
  validateVersion(version);
  validateRoleProfiles(config?.roleProfiles);
  if (!project || typeof project !== "object" || Array.isArray(project))
    throw new Error("Project context must be an object");
  if (!existing || typeof existing !== "object" || Array.isArray(existing))
    throw new Error("Existing artifacts must be a path-to-text object");
  for (const value of Object.values(existing))
    if (typeof value !== "string") throw new Error("Existing artifact content must be text");
  for (const key of ["name", "context"])
    if (project[key] !== undefined && typeof project[key] !== "string")
      throw new Error("Project name and context must be text");
  if ([project.name, project.context].some((text) => text?.includes("grait:policy:")))
    throw new Error("Project context cannot contain managed policy boundaries");
  const policy = (
    typeof GRAIT_SHARED_POLICY === "string"
      ? GRAIT_SHARED_POLICY
      : await readFile(policyUrl, "utf8")
  ).trim();
  const artifacts = {};
  /**
   * Adds an artifact with its updated managed block to the generated output.
   * @param {string} path Repository-relative artifact path.
   * @param {string} body Managed block content.
   * @param {object} [options={}] Initial content and managed marker placement.
   * @param {string} [options.initial] Content to use when the artifact does not exist.
   * @param {boolean} [options.comment=false] Whether to use line-comment markers.
   * @param {boolean} [options.prepend=false] Whether to add a new block before existing content.
   * @returns {void}
   */
  const emit = (path, body, options = {}) => {
    const original = existing[path] ?? options.initial ?? "";
    artifacts[path] = updateManaged(original, body, version, options);
  };
  const context = [project.name ? `# ${project.name}` : "# Project instructions", project.context]
    .filter(Boolean)
    .join("\n\n");
  emit(REPOSITORY_FILES.AGENTS_INSTRUCTIONS, `${context}\n\n${policy}`);
  const harnessInstructions = `Read \`${REPOSITORY_FILES.AGENTS_INSTRUCTIONS}\` for shared engineering policy and the project's stack and exact commands. Use \`grait orchestrator\` for local queue coordination and \`grait github\` for scoped publishing. Apply the selected GRAIT role instructions. Humans approve, merge, and release.`;
  if (harness === HARNESS.CODEX) {
    emit(
      REPOSITORY_FILES.CODEX_CONFIG,
      `# GRAIT role instructions are installed in ${AGENT_ROOTS[HARNESS.CODEX]} and ${SKILL_ROOTS[HARNESS.CODEX]}.\n# Read ${REPOSITORY_FILES.AGENTS_INSTRUCTIONS}; run grait orchestrator and grait github from this repository.\n# Existing model, permissions, and other user settings remain authoritative.`,
      { comment: true },
    );
  } else {
    emit(
      harness === HARNESS.CLAUDE
        ? REPOSITORY_FILES.CLAUDE_INSTRUCTIONS
        : REPOSITORY_FILES.COPILOT_INSTRUCTIONS,
      harnessInstructions,
    );
  }
  for (const [role, definition] of Object.entries(roles)) {
    const name = `grait-${role}`;
    const body = roleBody(role, definition.instructions);
    const fields = config
      ? nativeRoleFields(harness, resolveRoleProfile(config, harness, role))
      : {};
    emit(`${SKILL_ROOTS[harness]}/${name}/SKILL.md`, body, {
      initial: frontmatter(name, definition.description),
    });
    if (harness === HARNESS.CODEX) {
      // Standalone role files keep project-level model and permission settings intact.
      const instructions = `${body}\n\n${harnessInstructions}`;
      const rolePath = `${AGENT_ROOTS[HARNESS.CODEX]}/${name}.toml`;
      const original = existing[rolePath] || "";
      const unmanaged = original.replace(
        /^# grait:policy:start version=[^\r\n]+\r?\n[\s\S]*?^# grait:policy:end$/m,
        "",
      );
      const nativeSettings = Object.keys(fields).length ? parseToml(unmanaged) : undefined;
      // User-owned role metadata and instructions stay in their original fragment.
      const userRole = nativeSettings
        ? ["name", "description", "developer_instructions"].some((key) =>
            Object.hasOwn(nativeSettings, key),
          )
        : /^\s*(?:name|description|developer_instructions)\s*=/m.test(unmanaged);
      const roleConfig = userRole
        ? instructions
            .split("\n")
            .map((line) => `# ${line}`)
            .join("\n")
        : `name = ${JSON.stringify(name)}\ndescription = ${JSON.stringify(definition.description)}\ndeveloper_instructions = ${JSON.stringify(instructions)}`;
      const profile = Object.entries(fields)
        .filter(([key]) => !Object.hasOwn(nativeSettings, key))
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
      // Put synthesized settings before user TOML tables so they stay at the root.
      emit(rolePath, [roleConfig, ...profile].join("\n"), {
        comment: true,
        prepend: profile.length > 0,
      });
    } else {
      const path =
        harness === HARNESS.CLAUDE
          ? `${AGENT_ROOTS[HARNESS.CLAUDE]}/${name}.md`
          : `${AGENT_ROOTS[HARNESS.COPILOT]}/${name}.agent.md`;
      emit(path, body, { initial: frontmatter(name, definition.description) });
      artifacts[path] = applyRoleFrontmatter(artifacts[path], fields);
    }
  }
  return artifacts;
}
