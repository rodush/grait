/**
 * Renders the full before and after contents of changed artifacts.
 * @param {object[]} changes - Artifact changes approved for display.
 * @returns {string} Artifact patch text.
 */
function renderArtifactDiff(changes) {
  return changes
    .map(
      ({ path, before, after }) =>
        `--- ${before === null ? "/dev/null" : `a/${path}`}\n+++ ${after === null ? "/dev/null" : `b/${path}`}\n@@\n${
          before === null
            ? ""
            : before
                .split("\n")
                .map((line) => `-${line}`)
                .join("\n") + "\n"
        }${
          after === null
            ? ""
            : after
                .split("\n")
                .map((line) => `+${line}`)
                .join("\n")
        }`,
    )
    .join("\n\n");
}

/**
 * Summarizes an artifact plan and optionally appends the full patch.
 * @param {object} plan - Artifact plan produced by the selected operation.
 * @param {object[]} plan.changes - Changes containing each path and its before and after contents.
 * @param {object} options - Display metadata for the plan.
 * @param {string} options.operation - CLI operation being planned.
 * @param {string} options.version - Target package version.
 * @param {string} options.revision - Git revision pinned by the target validation workflow.
 * @param {object} [options.current] - Current package version and revision for an upgrade.
 * @param {string} [options.legacyRevision] - Original template Git revision for a migration.
 * @param {{current: string, target: string}} [options.harness] - Installed and selected harness of a harness switch.
 * @param {boolean} [options.showDiff=false] - Whether to append the artifact patch.
 * @returns {string} Plan text for the operator.
 */
export function renderInstallationPlan(
  { changes },
  { operation, version, revision, current, legacyRevision, harness, showDiff = false },
) {
  const lines = [`GRAIT ${operation} plan`];
  if (current) {
    lines.push(`  Current version: ${current.version}`, `  Current revision: ${current.revision}`);
  }
  if (legacyRevision) lines.push(`  Legacy template revision: ${legacyRevision}`);
  if (harness)
    lines.push(`  Current harness: ${harness.current}`, `  Target harness: ${harness.target}`);
  lines.push(
    `  Target version: ${version}`,
    `  Target revision: ${revision}`,
    `  Validation workflow pin: ${revision}`,
  );
  if (!changes.length) return [...lines, "No artifact changes."].join("\n");

  const groups = { Added: [], Changed: [], Removed: [] };
  for (const { path, before, after } of changes) {
    const group = before === null ? groups.Added : after === null ? groups.Removed : groups.Changed;
    group.push(path);
  }
  for (const [label, paths] of Object.entries(groups)) {
    if (paths.length) lines.push(`${label}:`, ...paths.map((path) => `  ${path}`));
  }
  if (showDiff) lines.push("", renderArtifactDiff(changes));
  return lines.join("\n");
}
