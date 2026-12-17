import { createHash } from "node:crypto";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { command, withoutCredentials } from "../scripts/lib/setup-process.mjs";
import { privateStagingDirectory } from "./installer-services.mjs";
import {
  CLI_COMMANDS,
  NO_CREDENTIAL_HELPERS,
  PACKAGE_ENTRY,
  REPOSITORY_FILES,
  SOURCE_REPOSITORY,
} from "../scripts/lib/constants.mjs";
import { repositoryCloneUrl } from "../scripts/lib/naming.mjs";
import { FULL_SHA_PATTERN } from "../scripts/lib/package-distribution.mjs";

const templateRemote = repositoryCloneUrl(SOURCE_REPOSITORY);
const role = "(?:fix|implement|orchestrator|review|test|triage)";
const rolePath = new RegExp(
  `^(?:(?:automation|\\.agents|\\.claude|\\.github)/skills/grait-${role}/SKILL\\.md|\\.claude/agents/grait-${role}\\.md|\\.codex/agents/grait-${role}\\.toml|\\.github/agents/grait-${role}\\.agent\\.md)$`,
);
const legacyScripts = new Set([
  CLI_COMMANDS.ACTIVATE,
  CLI_COMMANDS.BOOTSTRAP,
  "bundle",
  "check",
  CLI_COMMANDS.GITHUB,
  "harnesses",
  CLI_COMMANDS.ORCHESTRATOR,
  "setup",
  "adapters/node-suite",
  "adapters/node-test-reporter",
  "adapters/test-observation",
  "lib/bootstrap",
  "lib/entrypoint",
  "lib/harness-runtime",
  "lib/harnesses",
  "lib/ledger",
  "lib/local-auth",
  "lib/local-context",
  "lib/orchestrator",
  "lib/policy",
  "lib/project",
  "lib/role-profiles",
  "lib/ruleset-setup",
  "lib/runtime-resources",
  "lib/setup-apps",
  "lib/setup-process",
  "lib/setup-state",
  "lib/tdd",
  "lib/verification",
]);
export const legacyValidationWorkflow = `${REPOSITORY_FILES.WORKFLOWS_DIRECTORY}/${REPOSITORY_FILES.CI_WORKFLOW}`;
const legacyFiles = new Set([
  legacyValidationWorkflow,
  REPOSITORY_FILES.AGENT_DEFINITIONS,
  REPOSITORY_FILES.SHARED_POLICY,
  REPOSITORY_FILES.CODEX_TEMPLATE,
  "dist/artifact-stage.mjs",
  PACKAGE_ENTRY,
  "dist/project-policy.mjs",
  ...[...legacyScripts].map((name) => `scripts/${name}.mjs`),
]);

/**
 * Checks whether a repository path is part of the legacy GRAIT scaffold.
 * @param {string} path Repository-relative path to check.
 * @returns {boolean} Whether the path matches a legacy scaffold entry.
 */
export function isLegacyScaffold(path) {
  return legacyFiles.has(path) || rolePath.test(path);
}

/**
 * Validates and normalizes a full legacy template commit SHA.
 * @param {string} revision Requested legacy template revision.
 * @returns {string} Lowercase commit SHA.
 */
export function validateLegacyRevision(revision) {
  if (!new RegExp(`^${FULL_SHA_PATTERN}$`, "i").test(revision ?? ""))
    throw new Error("Provide a full GRAIT template commit SHA with --legacy-revision");
  return revision.toLowerCase();
}

/**
 * Prepares a Git environment independent of inherited repository paths and credentials.
 * @returns {NodeJS.ProcessEnv} Filtered environment for Git subprocesses.
 */
function gitEnvironment() {
  const env = withoutCredentials();
  for (const name of [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_QUARANTINE_PATH",
    "GIT_WORK_TREE",
  ])
    delete env[name];
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
}

/**
 * Parses NUL-delimited Git tree or index entries.
 * @param {string} output Git tree or index listing.
 * @param {RegExp} pattern Pattern capturing file mode and blob ID from the entry metadata.
 * @returns {Map<string, {mode: string, oid: string}>} Matching blobs keyed by repository-relative path.
 */
function parseEntries(output, pattern) {
  const entries = new Map();
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const separator = entry.indexOf("\t");
    const object = entry.slice(0, separator).match(pattern);
    if (object) entries.set(entry.slice(separator + 1), { mode: object[1], oid: object[2] });
  }
  return entries;
}

/**
 * Fetches and inspects a pinned legacy template commit in a temporary bare repository.
 * @param {string} root Target repository root used to locate private staging.
 * @param {string} revision Validated lowercase template commit SHA.
 * @returns {Promise<{files: Map<string, {mode: string, oid: string}>, manifestContents: string|null}>} Template tree and package manifest when the legacy validation workflow is present.
 */
export async function loadLegacyTemplate(root, revision) {
  const cwd = await privateStagingDirectory(root, "grait-template-");
  const env = gitEnvironment();
  /**
   * Runs Git inside the temporary legacy template repository.
   * @param {string[]} args Git command arguments.
   * @returns {Promise.<{stdout: string, stderr: string, code: (number|null)}>} Pending result of the Git command.
   */
  const git = (args) => command("git", args, { cwd, env });
  try {
    await git(["init", "--bare", "--object-format=sha1", "--template="]);
    await git([
      ...NO_CREDENTIAL_HELPERS,
      "-c",
      "http.extraHeader=",
      "fetch",
      "--depth=1",
      "--no-tags",
      templateRemote,
      revision,
    ]).catch(() => {
      throw new Error("Could not fetch --legacy-revision from the canonical GRAIT Git repository");
    });
    const { stdout: fetched } = await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (fetched.trim() !== revision)
      throw new Error("The fetched GRAIT template commit does not match --legacy-revision");
    const { stdout } = await git(["ls-tree", "-r", "-z", "--full-tree", revision]);
    const files = parseEntries(stdout, new RegExp(`^(100(?:644|755)) blob (${FULL_SHA_PATTERN})$`));
    const manifest = files.get("package.json");
    const manifestContents =
      manifest && files.has(legacyValidationWorkflow)
        ? (await git(["cat-file", "blob", manifest.oid])).stdout
        : null;
    return { files, manifestContents };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/**
 * Reads stage-zero file entries from the target repository's Git index.
 * @param {string} root Target repository root.
 * @returns {Promise<Map<string, {mode: string, oid: string}>>} File mode and blob ID by indexed path.
 */
export async function indexedFiles(root) {
  const { stdout } = await command("git", ["ls-files", "--stage", "-z"], {
    cwd: root,
    env: gitEnvironment(),
  });
  return parseEntries(stdout, new RegExp(`^(100(?:644|755)) (${FULL_SHA_PATTERN}) 0$`));
}

/**
 * Searches repository files for literal references to legacy paths.
 * @param {string} root Target repository root.
 * @param {Iterable<string>} patterns Literal search terms.
 * @param {string[]} pathspecs Git pathspecs limiting which files are searched.
 * @returns {Promise<string[]>} Paths of files that contain a match.
 */
async function grepReferences(root, patterns, pathspecs) {
  const result = await command(
    "git",
    ["grep", "--untracked", "-I", "-l", "-z", "-F", "-f", "-", "--", ...pathspecs],
    { cwd: root, env: gitEnvironment(), input: [...patterns].join("\n"), allowFailure: true },
  );
  if (result.code !== 0 && result.code !== 1)
    throw new Error("Could not check retained project files for legacy dependencies");
  return result.stdout.split("\0").filter(Boolean);
}

/**
 * Finds retained repository files with literal references to legacy scaffolding.
 * @param {string} root Target repository root.
 * @param {string[]} candidates Legacy paths whose references are checked.
 * @param {string[]} superseded Paths to exclude from the search.
 * @returns {Promise<string[]>} Sorted, deduplicated paths of retained files containing references.
 */
export async function retainedLegacyReferences(root, candidates, superseded) {
  if (!candidates.length) return [];
  const exclusions = superseded.map((path) => `:(top,exclude,literal)${path}`);
  const basenames = new Set(candidates.map((path) => posix.basename(path)));
  const paths = new Set([...candidates, ...[...basenames].map((name) => `/${name}`)]);
  // Retained workflows may use a filename relative to a step or job working directory.
  const [references, workflowReferences] = await Promise.all([
    grepReferences(root, paths, [
      ":(exclude,glob)**/*.md",
      ":(exclude,glob)**/node_modules/**",
      ...exclusions,
    ]),
    grepReferences(root, basenames, [
      ":(top,glob).github/workflows/*.yml",
      ":(top,glob).github/workflows/*.yaml",
      ...exclusions,
    ]),
  ]);
  return [...new Set([...references, ...workflowReferences])].sort();
}

/**
 * Confirms that an indexed, UTF-8 working-tree file exactly matches its legacy template blob.
 * @param {string} root Resolved target repository root.
 * @param {string} path Repository-relative file path.
 * @param {{mode: string, oid: string}|undefined} template Expected template blob and Git mode.
 * @param {{mode: string, oid: string}|undefined} indexed Corresponding target index entry.
 * @returns {Promise<{content: string, mode: number}|null>} Matching file content and permissions, or null if it cannot be verified.
 */
export async function verifiedTemplateFile(root, path, template, indexed) {
  if (!template || indexed?.oid !== template.oid || indexed.mode !== template.mode) return null;
  const destination = join(root, path);
  try {
    const info = await lstat(destination);
    const mode = info.mode & 0o777;
    const gitMode = mode & 0o100 ? "100755" : "100644";
    if (
      !info.isFile() ||
      gitMode !== template.mode ||
      (await realpath(destination)) !== destination
    )
      return null;
    const bytes = await readFile(destination);
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    const content = bytes.toString("utf8");
    if (oid !== template.oid || !Buffer.from(content).equals(bytes)) return null;
    return { content, mode };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
}
