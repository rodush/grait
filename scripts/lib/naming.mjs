/**
 * Names, URLs and markers that more than one GRAIT module builds or parses.
 */
import { GITHUB_URL, PACKAGE_BASENAME } from "./constants.mjs";

/**
 * Names the branch of a claimed issue.
 * @param {number} issue Issue number.
 * @returns {string} Branch name, such as `agent/issue-7`.
 */
export const issueBranch = (issue) => `agent/issue-${issue}`;

/**
 * Names the per-issue worktree and scratch directory.
 * @param {number} issue Issue number.
 * @returns {string} Directory name, such as `issue-7`.
 */
export const issueDirectory = (issue) => `issue-${issue}`;

/**
 * Names the sibling directory that holds a repository's issue worktrees.
 * @param {string} repo Repository as `owner/name`.
 * @returns {string} Directory name, such as `name-worktrees`.
 */
export const worktreesDirectory = (repo) => `${repo.split("/")[1]}-worktrees`;

/**
 * Names the generated skill and agent of a workflow role.
 * @param {string} role Workflow role.
 * @returns {string} Role name, such as `grait-review`.
 */
export const roleName = (role) => `${PACKAGE_BASENAME}-${role}`;

/**
 * Builds the path of a skill definition.
 * @param {string} root Skill root directory.
 * @param {string} name Skill name.
 * @returns {string} Path of the skill's `SKILL.md`.
 */
export const skillPath = (root, name) => `${root}/${name}/SKILL.md`;

/**
 * Builds the HTTPS clone URL of a GitHub repository.
 * @param {string} repo Repository as `owner/name`.
 * @returns {string} Clone URL.
 */
export const repositoryCloneUrl = (repo) => `${GITHUB_URL}/${repo}.git`;

/**
 * Builds the npm Git package spec of a GitHub repository.
 * @param {string} repo Repository as `owner/name`.
 * @returns {string} Package spec, such as `git+https://github.com/owner/name.git`.
 */
export const gitPackageSpec = (repo) => `git+${repositoryCloneUrl(repo)}`;

/**
 * Builds the Project description marker that binds a Project to its orchestrator repository.
 * @param {string} repo Repository as `owner/name`.
 * @returns {string} Binding marker.
 */
export const projectBinding = (repo) => `[agent-controller:${repo}]`;

/**
 * Reads the bound orchestrator repository from a Project description.
 * @param {string|undefined|null} description Project short description.
 * @returns {string|undefined} Bound repository, or undefined when unbound.
 */
export const projectBindingRepository = (description) =>
  description?.match(/\[agent-controller:([^\]]+)\]/)?.[1];

/** Start and end markers of the managed policy block in Markdown and comment syntax. */
export const POLICY_MARKERS = Object.freeze({
  MARKDOWN_START: "<!-- grait:policy:start version=",
  MARKDOWN_END: "<!-- grait:policy:end -->",
  COMMENT_START: "# grait:policy:start version=",
  COMMENT_END: "# grait:policy:end",
});

/** Managed policy block in Markdown syntax. */
export const MARKDOWN_POLICY_BLOCK =
  /<!-- grait:policy:start version=[^\r\n<>]+ -->\r?\n[\s\S]*?<!-- grait:policy:end -->/;

/** Managed policy block in comment syntax. */
export const COMMENT_POLICY_BLOCK =
  /^# grait:policy:start version=[^\r\n]+\r?\n[\s\S]*?^# grait:policy:end$/m;

/** Prefix that every managed policy marker starts with. */
export const POLICY_MARKER_PREFIX = "grait:policy:";

/**
 * Counts managed policy start and end markers.
 * @param {string} text Artifact text.
 * @returns {number} Number of markers.
 */
export const policyMarkerCount = (text) => (text.match(/grait:policy:(?:start|end)/g) || []).length;

/**
 * Reports whether text contains a managed policy start or end marker.
 * @param {string} text Artifact text.
 * @returns {boolean} Whether a marker is present.
 */
export const hasPolicyMarker = (text) => policyMarkerCount(text) > 0;
