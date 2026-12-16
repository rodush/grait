import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  ciTarball,
  fullSha,
  registryVersion,
  repository,
} from "../scripts/lib/package-distribution.mjs";
import { command, withoutCredentials } from "../scripts/lib/setup-process.mjs";
import { bundledRuntime, runtimeFile } from "../scripts/lib/runtime-resources.mjs";
import {
  CLI_OPTIONS,
  GITHUB_API,
  GITHUB_URL,
  NPM_FLAGS,
  NPM_REGISTRIES,
  PACKAGE_BASENAME,
  PACKAGE_ENTRY,
  PACKAGE_NAME,
  PACKAGE_SCOPE,
  PROVENANCE_KINDS,
  SOURCE_REPOSITORY,
} from "../scripts/lib/constants.mjs";
import { gitPackageSpec } from "../scripts/lib/naming.mjs";

export const canonicalPackage = gitPackageSpec(repository);
export const globalInstallCommand = `npm install --global ${NPM_FLAGS.IGNORE_SCRIPTS} ${PACKAGE_NAME}@VERSION`;
/**
 * Escapes text for literal use in a regular expression.
 * @param {string} text - Literal text.
 * @returns {string} Pattern source matching exactly the text.
 */
const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const githubHost = escapePattern(new URL(GITHUB_URL).host);
const gitSource = new RegExp(
  `^git\\+(?:${escapePattern(GITHUB_URL)}\\/|ssh:\\/\\/git@${githubHost}[:/])` +
    `${escapePattern(SOURCE_REPOSITORY)}(?:\\.git)?#([a-f0-9]{40})$`,
  "i",
);

/**
 * Builds npm options that pin both the default and the GRAIT scope registry.
 * @param {string} registry - Official registry origin.
 * @returns {string[]} npm registry options.
 */
const registryOptions = (registry) => [
  `${NPM_FLAGS.REGISTRY}=${registry}`,
  `${NPM_FLAGS.SCOPED_REGISTRY}=${registry}`,
];
const pinPattern = /^(?:[a-f0-9]{12}|[a-f0-9]{40})$/i;
const tagPattern = /^v\d+\.\d+\.\d+$/;
const receiptName = "grait-provenance.json";

/** Command-line options that only `install-global` accepts. */
const INSTALL_GLOBAL_OPTIONS = Object.freeze({ PREFIX: "prefix" });
const canonicalRaw = `https://raw.githubusercontent.com/${repository}`;

/**
 * Locates both the current scoped and the historical unscoped npm installations.
 * @param {string} modules - Path to the node_modules directory.
 * @returns {string[]} Candidate executable paths.
 */
function cliCandidates(modules) {
  return [PACKAGE_NAME, PACKAGE_BASENAME].map((name) => join(modules, name, PACKAGE_ENTRY));
}

/**
 * Inspects an optional executable or receipt without following symlinks.
 * @param {string} path - Candidate file path.
 * @returns {Promise<module:node:fs.Stats|undefined>} File metadata, if present.
 */
async function optionalFile(path) {
  return lstat(path).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/**
 * Computes the digest of the installed CLI revision.
 * @param {Buffer} bytes - Installed CLI contents.
 * @returns {string} The SHA-256 digest.
 */
function cliDigest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Resolves the installed package revision from its lock data.
 * @param {string} lockPath - Package lockfile path.
 * @param {string} lockRoot - Directory used to resolve lockfile package keys.
 * @param {string} packageRoot - Installed package directory.
 * @returns {Promise<string|null|undefined>} Resolved package source, null when unpinned, or undefined when absent.
 */
async function resolvedFromLock(lockPath, lockRoot, packageRoot) {
  let text;
  try {
    text = await readFile(lockPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const key = relative(lockRoot, packageRoot).split(sep).join("/");
  const { packages } = JSON.parse(text);
  return packages && Object.hasOwn(packages, key) ? (packages[key]?.resolved ?? null) : undefined;
}

/**
 * Reads the installation receipt for the selected revision.
 * @param {string} packageRoot - Installed GRAIT package directory.
 * @param {string} cliPath - Installed CLI file path.
 * @returns {Promise<string|undefined>} Verified Git revision, or undefined when no receipt exists.
 */
async function readReceipt(packageRoot, cliPath) {
  const path = join(packageRoot, receiptName);
  const info = await optionalFile(path);
  if (!info) return undefined;
  if (!info.isFile() || info.mode & 0o022 || info.size > 1024)
    throw new Error("Unsafe GRAIT global installation provenance");
  const { source, sha256 } = JSON.parse(await readFile(path, "utf8"));
  const match = typeof source === "string" && source.match(gitSource);
  if (!match || typeof sha256 !== "string" || sha256 !== cliDigest(await readFile(cliPath)))
    throw new Error("GRAIT global installation provenance does not match the running executable");
  return match[1].toLowerCase();
}

/**
 * Identifies the registry used by npm without trusting arbitrary package URLs.
 * @param {string|null|undefined} resolved - The npm lockfile source, when available.
 * @param {string|undefined} publishRegistry - The installed manifest's publication registry.
 * @returns {string[]} Allowed registry lookups in order.
 */
function provenanceRegistries(resolved, publishRegistry) {
  const origin = URL.parse(resolved)?.origin;
  for (const candidate of [origin, publishRegistry]) {
    if (candidate === NPM_REGISTRIES.PUBLIC || candidate === NPM_REGISTRIES.GITHUB_PACKAGES)
      return [candidate];
  }
  // Some global installs have no lockfile. Try the public copy before requiring credentials.
  return [NPM_REGISTRIES.PUBLIC, NPM_REGISTRIES.GITHUB_PACKAGES];
}

/**
 * Isolates a registry install and enforces the fixed registry for the GRAIT scope.
 * @param {string} registry - Official registry origin.
 * @param {string} stage - Private npm working directory.
 * @returns {object} npm options and environment for this registry.
 */
function registryInstallOptions(registry, stage) {
  const env = withoutCredentials();
  const options = registryOptions(registry);
  if (registry === NPM_REGISTRIES.PUBLIC) {
    delete env.NODE_AUTH_TOKEN;
    delete env.NPM_TOKEN;
    options.push(
      `--userconfig=${join(stage, "user-npmrc")}`,
      `--globalconfig=${join(stage, "global-npmrc")}`,
    );
  }
  return { env, options };
}

/**
 * Installs an exact official registry package with scripts disabled and a fresh cache.
 * @param {string} stage - Private npm working directory.
 * @param {string} registry - Official registry origin.
 * @param {string} version - Exact published version.
 * @returns {Promise<boolean>} Whether retrieval succeeded.
 */
async function installRegistryPackage(stage, registry, version) {
  const { env, options } = registryInstallOptions(registry, stage);
  const result = await command(
    "npm",
    [
      "install",
      NPM_FLAGS.PREFIX,
      stage,
      NPM_FLAGS.NO_GLOBAL,
      NPM_FLAGS.IGNORE_SCRIPTS,
      NPM_FLAGS.NO_AUDIT,
      NPM_FLAGS.NO_FUND,
      NPM_FLAGS.NO_PACKAGE_LOCK,
      NPM_FLAGS.PREFER_ONLINE,
      "--fetch-retries=0",
      "--cache",
      join(stage, "cache"),
      ...options,
      `${PACKAGE_NAME}@${version}`,
    ],
    { cwd: stage, env, timeoutMs: 30_000, allowFailure: true },
  );
  return result.code === 0;
}

/**
 * Reads the fresh package manifest and, for CI releases, the reference executable bytes.
 * @param {string} version - Exact published package version.
 * @param {string[]} registries - Fixed registry origins to try, in order.
 * @returns {Promise<object>} Verified registry transport and retrieved package data.
 */
async function publishedRegistryPackage(version, registries) {
  for (const registry of registries) {
    const stage = await mkdtemp(join(tmpdir(), "grait-npm-provenance-"));
    try {
      if (!(await installRegistryPackage(stage, registry, version))) continue;
      const packageRoot = join(stage, "node_modules", PACKAGE_NAME);
      const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
      const executable =
        manifest.graitDistribution === ciTarball
          ? await readFile(join(packageRoot, PACKAGE_ENTRY))
          : undefined;
      return { manifest, executable, registry };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  throw new Error("Could not retrieve the exact GRAIT registry package");
}

/**
 * Reads an immutable file from GRAIT's canonical repository.
 * @param {string} revision - Full canonical source SHA.
 * @param {string} path - Repository-relative file.
 * @param {function} fetcher - Fetch implementation.
 * @returns {Promise<Response>} Canonical raw-file response.
 */
function canonicalFile(revision, path, fetcher) {
  return fetcher(`${canonicalRaw}/${revision}/${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
}

/**
 * Verifies the registry package against the exact release and its source commit.
 * @param {string} packageRoot - Installed package directory.
 * @param {string} cliPath - Installed CLI file path.
 * @param {string|null|undefined} resolved - npm lockfile source, when available.
 * @param {function} fetcher - Fetch implementation for reading upstream files.
 * @returns {Promise<object>} Verified registry release identity and transport.
 */
async function registryProvenance(packageRoot, cliPath, resolved, fetcher) {
  const {
    name,
    version,
    graitSourceRevision: revision,
    graitDistribution: distribution,
    publishConfig,
  } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (
    name !== PACKAGE_NAME ||
    typeof version !== "string" ||
    !registryVersion.test(version) ||
    typeof revision !== "string" ||
    !fullSha.test(revision)
  )
    throw new Error("Missing or invalid GRAIT registry package provenance");

  const sha = revision.toLowerCase();
  const [{ manifest: published, executable, registry }, sourceResponse, localBytes] =
    await Promise.all([
      publishedRegistryPackage(version, provenanceRegistries(resolved, publishConfig?.registry)),
      canonicalFile(sha, "package.json", fetcher),
      readFile(cliPath),
    ]);
  if (
    published.name !== name ||
    published.version !== version ||
    typeof published.graitSourceRevision !== "string" ||
    published.graitSourceRevision.toLowerCase() !== sha ||
    published.graitDistribution !== distribution
  )
    throw new Error("GRAIT installation provenance does not match the published registry version");

  if (!sourceResponse.ok) throw new Error("Could not retrieve the published GRAIT source commit");
  const source = await sourceResponse.json();
  if (source.version !== version || source.graitDistribution !== distribution)
    throw new Error("The GRAIT registry package does not match its published source commit");

  if (distribution === ciTarball) {
    if (source.name !== name || !localBytes.equals(executable))
      throw new Error("The GRAIT installation does not match the published executable");
  } else {
    if (distribution !== undefined)
      throw new Error("Unrecognized GRAIT registry distribution format");
    const trackedExecutable = await canonicalFile(sha, PACKAGE_ENTRY, fetcher);
    if (
      !trackedExecutable.ok ||
      !localBytes.equals(Buffer.from(await trackedExecutable.arrayBuffer()))
    )
      throw new Error("The GRAIT registry package does not match its published source commit");
  }
  return { revision: sha, kind: PROVENANCE_KINDS.REGISTRY, registry, version, distribution };
}

/**
 * Loads provenance proving where the installed CLI came from.
 * @param {object} [options] - Provenance lookup options.
 * @param {string} [options.cliPath] - Installed CLI path to verify.
 * @param {boolean} [options.searchParents=true] - Whether to search parent directories for lockfiles.
 * @param {boolean} [options.allowRegistry=true] - Whether to verify registry installations.
 * @param {function} [options.fetcher=fetch] - Fetch implementation for reading upstream files.
 * @returns {Promise<object|undefined>} Verified revision source and registry release, if available.
 */
export async function installedProvenance({
  cliPath = bundledRuntime ? runtimeFile : undefined,
  searchParents = true,
  allowRegistry = true,
  fetcher = fetch,
} = {}) {
  if (!cliPath) return undefined;
  const packageRoot = dirname(dirname(cliPath));
  const scopeOrModules = dirname(packageRoot);
  const scoped = basename(scopeOrModules) === PACKAGE_SCOPE;
  const modules = scoped ? dirname(scopeOrModules) : scopeOrModules;
  if (basename(packageRoot) !== PACKAGE_BASENAME || basename(modules) !== "node_modules")
    return undefined;
  const receipt = await readReceipt(packageRoot, cliPath);
  if (receipt) return { revision: receipt, kind: PROVENANCE_KINDS.GLOBAL };
  const root = dirname(modules);
  let resolved = await resolvedFromLock(join(modules, ".package-lock.json"), root, packageRoot);
  // npm can omit its hidden lock, for example after a different client handles node_modules.
  for (let dir = root; resolved === undefined; dir = dirname(dir)) {
    resolved = await resolvedFromLock(join(dir, "npm-shrinkwrap.json"), dir, packageRoot);
    if (resolved === undefined)
      resolved = await resolvedFromLock(join(dir, "package-lock.json"), dir, packageRoot);
    if (!searchParents || dirname(dir) === dir) break;
  }
  const match = typeof resolved === "string" && resolved.match(gitSource);
  if (match) return { revision: match[1].toLowerCase(), kind: PROVENANCE_KINDS.NPM };
  if (scoped && allowRegistry) return registryProvenance(packageRoot, cliPath, resolved, fetcher);
  return undefined;
}

/**
 * Resolves the exact installed GRAIT revision.
 * @param {object} options - Provenance lookup options.
 * @returns {Promise<string|undefined>} Installed Git revision, if verified.
 */
export async function installedRevision(options) {
  return (await installedProvenance(options))?.revision;
}

/**
 * Formats the immutable Git revision pin for installation metadata.
 * @param {string} requested - Full SHA or accepted SHA prefix.
 * @returns {string} The normalized revision pin.
 */
export function revisionPin(requested) {
  if (typeof requested !== "string" || !pinPattern.test(requested))
    throw new Error("Provide a full Git commit SHA or its 12-character prefix with --revision");
  return requested.toLowerCase();
}

/**
 * Creates the error used when installed provenance is missing or invalid.
 * @param {string} [message] - Error detail to include.
 * @returns {Error} Recovery error with the global installation command.
 */
export function provenanceError(
  message = "Cannot verify the running GRAIT package's Git revision.",
) {
  return new Error(
    message +
      "\nReplace VERSION with an exact published release to recover:\n  " +
      globalInstallCommand,
  );
}

/**
 * Requires trusted provenance before using the installed CLI.
 * @returns {Promise<object>} Verified installed revision and source kind.
 */
export async function requireInstalledProvenance() {
  let provenance;
  try {
    provenance = await installedProvenance();
  } catch {
    throw provenanceError(
      "GRAIT installation provenance is invalid or does not match the running package.",
    );
  }
  if (!provenance) throw provenanceError();
  return provenance;
}

/**
 * Resolves the revision requested for a new installation.
 * @param {string} requested - Requested full SHA or accepted prefix.
 * @param {object} options - Revision resolution options.
 * @param {boolean} [options.requireInstalled] - Whether installed provenance is mandatory.
 * @returns {Promise<string>} The resolved full Git revision.
 */
export async function resolveInstallRevision(requested, { requireInstalled } = {}) {
  return (await resolveInstallProvenance(requested, { requireInstalled })).revision;
}

/**
 * Checks the requested pin and keeps the selected package's transport information.
 * @param {string} requested - Full SHA or accepted prefix.
 * @param {object} options - Installation provenance requirements.
 * @param {boolean} [options.requireInstalled] - Whether installed provenance is mandatory.
 * @returns {Promise<object>} Verified revision and, if present, registry release.
 */
export async function resolveInstallProvenance(requested, { requireInstalled }) {
  const pin = revisionPin(requested);
  const provenance = await installedProvenance().catch(() => {
    throw provenanceError("Could not read the installed GRAIT Git revision.");
  });
  if (!provenance) {
    if (!requireInstalled && pin.length === 40) return { revision: pin };
    throw provenanceError();
  }
  if (!provenance.revision.startsWith(pin))
    throw new Error(
      `Requested Git revision ${pin} does not match the running GRAIT package (${provenance.revision}).`,
    );
  return provenance;
}

/**
 * Selects the requested revision for initialization.
 * @param {string|undefined} requested - Revision SHA, tag, or omitted selector.
 * @returns {string|undefined} Validated selector, if supplied.
 */
export function initSelector(requested) {
  if (requested === undefined || tagPattern.test(requested)) return requested;
  return revisionPin(requested);
}

/**
 * Verifies a fetched package by its canonical Git lock entry and real executable path.
 * @param {object} options - Verification inputs.
 * @param {string} options.stage - Private staging directory.
 * @param {string} options.selector - Requested tag or commit selector.
 * @returns {Promise<{cliPath: string, revision: string}>} Verified CLI path and resolved revision.
 */
export async function verifyFetchedGitPackage({ stage, selector }) {
  for (const cliPath of cliCandidates(join(stage, "node_modules"))) {
    const info = await optionalFile(cliPath);
    if (!info?.isFile() || (await realpath(cliPath)) !== cliPath) continue;
    const resolved = await installedProvenance({
      cliPath,
      searchParents: false,
      allowRegistry: false,
    });
    if (
      resolved?.kind === PROVENANCE_KINDS.NPM &&
      (tagPattern.test(selector) || resolved.revision.startsWith(selector))
    )
      return { cliPath, revision: resolved.revision };
  }
  throw new Error("Unverified Git installation");
}

/**
 * Resolves a canonical source selection to a full SHA and reads its manifest.
 * @param {string} selector - Validated source SHA, prefix, or release tag.
 * @returns {Promise<object>} Canonical commit identity and package manifest.
 */
async function canonicalSelection(selector) {
  let revision = selector;
  if (!fullSha.test(selector)) {
    const response = await fetch(`${GITHUB_API.URL}/repos/${repository}/commits/${selector}`, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Cannot resolve the canonical GRAIT source revision");
    ({ sha: revision } = await response.json());
    if (
      typeof revision !== "string" ||
      !fullSha.test(revision) ||
      (!tagPattern.test(selector) && !revision.startsWith(selector))
    )
      throw new Error("Canonical GRAIT source revision does not match the requested pin");
  }
  const response = await canonicalFile(revision, "package.json", fetch);
  if (!response.ok) throw new Error("Cannot read the canonical GRAIT package manifest");
  return { revision, manifest: await response.json() };
}

/**
 * Fetches the prebuilt package for the selected canonical revision.
 * @param {object} options - Fetch inputs.
 * @param {string} options.stage - Private staging directory.
 * @param {string} options.selector - Requested tag or commit selector.
 * @returns {Promise<{cliPath: string, revision: string}>} Verified selected CLI and revision.
 */
export async function fetchInitRevision({ stage, selector }) {
  // A historical Git install can still prove its revision through npm's canonical Git lock entry.
  const source = await canonicalSelection(selector).catch(() => undefined);
  const { revision = selector, manifest } = source ?? {};
  if (manifest?.graitDistribution !== undefined) {
    if (
      manifest.graitDistribution !== ciTarball ||
      manifest.name !== PACKAGE_NAME ||
      typeof manifest.version !== "string" ||
      !registryVersion.test(manifest.version) ||
      !(await installRegistryPackage(stage, NPM_REGISTRIES.PUBLIC, manifest.version))
    )
      throw new Error(`No verified prebuilt GRAIT release is available for ${revision}`);
    const cliPath = join(stage, "node_modules", PACKAGE_NAME, PACKAGE_ENTRY);
    const packageRoot = dirname(dirname(cliPath));
    const packed = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
    if (
      !(await optionalFile(cliPath))?.isFile() ||
      (await realpath(cliPath)) !== cliPath ||
      packed.name !== manifest.name ||
      packed.version !== manifest.version ||
      packed.graitDistribution !== ciTarball ||
      packed.graitSourceRevision !== revision
    )
      throw new Error(`The published GRAIT package does not match source revision ${revision}`);
    return { cliPath, revision };
  }
  try {
    await command(
      "npm",
      [
        "install",
        NPM_FLAGS.PREFIX,
        stage,
        NPM_FLAGS.NO_GLOBAL,
        NPM_FLAGS.IGNORE_SCRIPTS,
        NPM_FLAGS.ALLOW_GIT_ROOT,
        "--package-lock",
        NPM_FLAGS.NO_AUDIT,
        NPM_FLAGS.NO_FUND,
        canonicalPackage + "#" + revision,
      ],
      { cwd: stage, env: withoutCredentials() },
    );
    return await verifyFetchedGitPackage({ stage, selector: revision });
  } catch {
    throw new Error(
      `Could not fetch and verify GRAIT at ${selector}. Modern revisions need an exact published release; historical revisions need a committed bundle.`,
    );
  }
}

/**
 * Installs the selected GRAIT revision in the target environment.
 * @param {object} options - Global installation options.
 * @param {string[]} options.args - CLI arguments for the install operation.
 * @param {string} options.cwd - Target working directory.
 * @returns {Promise<number>} Installation command exit code.
 */
export async function installGlobal({ args, cwd }) {
  const { values } = parseArgs({
    args,
    options: {
      [CLI_OPTIONS.HELP]: { type: "boolean", short: "h" },
      [INSTALL_GLOBAL_OPTIONS.PREFIX]: { type: "string" },
    },
  });
  if (values[CLI_OPTIONS.HELP]) {
    console.log(
      "Run install-global from an exact published or historical Git-pinned package. Set --prefix PATH to use an isolated npm prefix.",
    );
    return 0;
  }
  const { kind, revision, registry, version } = await requireInstalledProvenance();
  if (kind !== PROVENANCE_KINDS.NPM && kind !== PROVENANCE_KINDS.REGISTRY)
    throw provenanceError(
      "Select an exact published or historical Git package to install globally.",
    );
  const npmOptions = [
    "--global",
    ...(values[INSTALL_GLOBAL_OPTIONS.PREFIX]
      ? [NPM_FLAGS.PREFIX, values[INSTALL_GLOBAL_OPTIONS.PREFIX]]
      : []),
  ];
  const env = withoutCredentials();
  if (registry === NPM_REGISTRIES.PUBLIC) {
    delete env.NODE_AUTH_TOKEN;
    delete env.NPM_TOKEN;
  }
  const transport =
    kind === PROVENANCE_KINDS.REGISTRY
      ? [...registryOptions(registry), `${PACKAGE_NAME}@${version}`]
      : [NPM_FLAGS.ALLOW_GIT_ROOT, `${canonicalPackage}#${revision}`];
  const expected = await readFile(runtimeFile);
  const root = await command("npm", ["root", ...npmOptions], { cwd, env });
  const modules = root.stdout.trim();
  if (!modules || /[\r\n]/.test(modules))
    throw new Error("npm did not report a global package directory");
  await command(
    "npm",
    [
      "install",
      ...npmOptions,
      NPM_FLAGS.IGNORE_SCRIPTS,
      NPM_FLAGS.NO_AUDIT,
      NPM_FLAGS.NO_FUND,
      ...transport,
    ],
    { cwd, env },
  );
  let packageRoot;
  for (const cliPath of cliCandidates(modules)) {
    if ((await optionalFile(cliPath))?.isFile() && (await readFile(cliPath)).equals(expected)) {
      packageRoot = dirname(dirname(cliPath));
      break;
    }
  }
  if (!packageRoot)
    throw provenanceError("The global GRAIT executable does not match the verified package.");
  if (kind !== PROVENANCE_KINDS.REGISTRY) await writeReceipt(packageRoot, revision, expected);
  console.log(
    "Installed GRAIT globally at " + revision + ". Run grait init in your target checkout.",
  );
  return 0;
}

/**
 * Records verified historical Git installs because npm can omit a global lock entry.
 * @param {string} packageRoot - Global package directory.
 * @param {string} revision - Installed Git SHA.
 * @param {Buffer} expected - Verified executable.
 * @returns {Promise<void>} Resolves after saving the receipt.
 */
async function writeReceipt(packageRoot, revision, expected) {
  const temp = join(packageRoot, receiptName + "." + randomUUID());
  try {
    await writeFile(
      temp,
      JSON.stringify({
        source: canonicalPackage + "#" + revision,
        sha256: cliDigest(expected),
      }) + "\n",
      { flag: "wx", mode: 0o644 },
    );
    await rename(temp, join(packageRoot, receiptName));
  } finally {
    await rm(temp, { force: true });
  }
}
