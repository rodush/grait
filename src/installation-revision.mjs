import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { command, withoutCredentials } from "../scripts/lib/setup-process.mjs";
import { bundledRuntime, runtimeFile } from "../scripts/lib/runtime-resources.mjs";

export const canonicalPackage = "git+https://github.com/rodush/grait.git";
export const globalInstallCommand =
  "npm exec --yes --allow-git=all --ignore-scripts --package='" +
  canonicalPackage +
  "#main' -- grait install-global";
const gitSource =
  /^git\+(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com[:/])rodush\/grait(?:\.git)?#([a-f0-9]{40})$/i;
const fullSha = /^[a-f0-9]{40}$/i;
const pinPattern = /^(?:[a-f0-9]{12}|[a-f0-9]{40})$/i;
const tagPattern = /^v\d+\.\d+\.\d+$/;
const receiptName = "grait-provenance.json";
const registryPackage = "@rodush/grait";
const githubPackages = "https://npm.pkg.github.com";
const publicNpm = "https://registry.npmjs.org";
const registryVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const canonicalRaw = "https://raw.githubusercontent.com/rodush/grait";

/**
 * Locates both the current scoped and the historical unscoped npm installations.
 * @param {string} modules - Path to the node_modules directory.
 * @returns {string[]} Candidate executable paths.
 */
function cliCandidates(modules) {
  return [registryPackage, "grait"].map((name) => join(modules, name, "dist", "cli.mjs"));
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
    if (candidate === publicNpm || candidate === githubPackages) return [candidate];
  }
  // Some global installs have no lockfile. Try the public copy before requiring credentials.
  return [publicNpm, githubPackages];
}

/**
 * Reads the manifest shipped in a fresh copy of the exact registry package.
 * @param {string} version - Exact published package version.
 * @param {string[]} registries - Fixed registry origins to try.
 * @returns {Promise<object>} Manifest from the selected registry.
 */
async function publishedRegistryManifest(version, registries) {
  const stage = await mkdtemp(join(tmpdir(), "grait-npm-provenance-"));
  try {
    for (const registry of registries) {
      const env = withoutCredentials();
      const npmConfig = [];
      if (registry === publicNpm) {
        delete env.NODE_AUTH_TOKEN;
        delete env.NPM_TOKEN;
        npmConfig.push(
          `--userconfig=${join(stage, "user-npmrc")}`,
          `--globalconfig=${join(stage, "global-npmrc")}`,
        );
      }
      const result = await command(
        "npm",
        [
          "install",
          "--prefix",
          stage,
          "--no-global",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--no-package-lock",
          `--registry=${registry}`,
          `--@rodush:registry=${registry}`,
          "--prefer-online",
          "--fetch-retries=0",
          "--cache",
          join(stage, "cache"),
          ...npmConfig,
          `${registryPackage}@${version}`,
        ],
        { cwd: stage, env, timeoutMs: 30_000, allowFailure: true },
      );
      if (result.code !== 0) continue;
      return JSON.parse(
        await readFile(join(stage, "node_modules", registryPackage, "package.json"), "utf8"),
      );
    }
    throw new Error("Could not retrieve the exact GRAIT registry package");
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/**
 * Verifies the installed package against its registry release and immutable upstream files.
 * @param {string} packageRoot - Installed package directory.
 * @param {string} cliPath - Installed CLI file path.
 * @param {string|null|undefined} resolved - npm lockfile source, when available.
 * @param {function} fetcher - Fetch implementation for reading upstream files.
 * @returns {Promise<string>} Verified source revision.
 */
async function registryRevision(packageRoot, cliPath, resolved, fetcher) {
  const {
    name,
    version,
    graitSourceRevision: revision,
    publishConfig,
  } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (
    name !== registryPackage ||
    typeof version !== "string" ||
    !registryVersion.test(version) ||
    typeof revision !== "string" ||
    !fullSha.test(revision)
  )
    throw new Error("Missing or invalid GRAIT registry package provenance");

  const sha = revision.toLowerCase();
  const published = await publishedRegistryManifest(
    version,
    provenanceRegistries(resolved, publishConfig?.registry),
  );
  if (
    published.name !== name ||
    published.version !== version ||
    typeof published.graitSourceRevision !== "string" ||
    published.graitSourceRevision.toLowerCase() !== sha
  )
    throw new Error("GRAIT installation provenance does not match the published registry version");

  const url = `${canonicalRaw}/${sha}`;
  const options = { redirect: "error", signal: AbortSignal.timeout(30_000) };
  const [manifest, executable, localBytes] = await Promise.all([
    fetcher(`${url}/package.json`, options),
    fetcher(`${url}/dist/cli.mjs`, options),
    readFile(cliPath),
  ]);
  if (
    !manifest.ok ||
    !executable.ok ||
    (await manifest.json()).version !== version ||
    !localBytes.equals(Buffer.from(await executable.arrayBuffer()))
  )
    throw new Error("The GRAIT registry package does not match its published source commit");
  return sha;
}

/**
 * Loads provenance proving where the installed CLI came from.
 * @param {object} [options] - Provenance lookup options.
 * @param {string} [options.cliPath] - Installed CLI path to verify.
 * @param {boolean} [options.searchParents=true] - Whether to search parent directories for lockfiles.
 * @param {boolean} [options.allowRegistry=true] - Whether to verify registry installations.
 * @param {function} [options.fetcher=fetch] - Fetch implementation for reading upstream files.
 * @returns {Promise<{revision: string, kind: string}|undefined>} Verified revision source, if available.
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
  const scoped = basename(scopeOrModules) === "@rodush";
  const modules = scoped ? dirname(scopeOrModules) : scopeOrModules;
  if (basename(packageRoot) !== "grait" || basename(modules) !== "node_modules") return undefined;
  const receipt = await readReceipt(packageRoot, cliPath);
  if (receipt) return { revision: receipt, kind: "global" };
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
  if (match) return { revision: match[1].toLowerCase(), kind: "npm" };
  if (scoped && allowRegistry)
    return {
      revision: await registryRevision(packageRoot, cliPath, resolved, fetcher),
      kind: "registry",
    };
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
    message + "\nRecover the verified global installation with:\n  " + globalInstallCommand,
  );
}

/**
 * Requires trusted provenance before using the installed CLI.
 * @returns {Promise<{revision: string, kind: string}>} Verified installed revision and source kind.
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
  const pin = revisionPin(requested);
  const revision = await installedRevision().catch(() => {
    throw provenanceError("Could not read the installed GRAIT Git revision.");
  });
  if (!revision) {
    if (!requireInstalled && pin.length === 40) return pin;
    throw provenanceError();
  }
  if (!revision.startsWith(pin))
    throw new Error(
      "Requested Git revision " +
        pin +
        " does not match the running GRAIT package (" +
        revision +
        ").",
    );
  return revision;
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
      resolved?.kind === "npm" &&
      (tagPattern.test(selector) || resolved.revision.startsWith(selector))
    )
      return { cliPath, revision: resolved.revision };
  }
  throw new Error("Unverified Git installation");
}

/**
 * Fetches the selected GRAIT revision for initialization.
 * @param {object} options - Fetch inputs.
 * @param {string} options.stage - Private staging directory.
 * @param {string} options.selector - Requested tag or commit selector.
 * @returns {Promise<{cliPath: string, revision: string}>} Verified CLI path and resolved revision.
 */
export async function fetchInitRevision({ stage, selector }) {
  try {
    await command(
      "npm",
      [
        "install",
        "--prefix",
        stage,
        "--no-global",
        "--ignore-scripts",
        "--allow-git=root",
        "--package-lock",
        "--no-audit",
        "--no-fund",
        canonicalPackage + "#" + selector,
      ],
      { cwd: stage, env: withoutCredentials() },
    );
    return await verifyFetchedGitPackage({ stage, selector });
  } catch {
    throw new Error(
      "Could not fetch and verify GRAIT at " +
        selector +
        " from the canonical Git repository. Check the revision, npm, and GitHub connectivity.",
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
    options: { help: { type: "boolean", short: "h" }, prefix: { type: "string" } },
  });
  if (values.help) {
    console.log(
      "Run install-global from a canonical Git-pinned npm exec package. Set --prefix PATH to use an isolated npm prefix.",
    );
    return 0;
  }
  const { kind, revision } = await requireInstalledProvenance();
  if (kind !== "npm" || !fullSha.test(revision))
    throw provenanceError(
      "Run the Git bootstrap to select the revision before installing globally.",
    );
  const npmOptions = ["--global", ...(values.prefix ? ["--prefix", values.prefix] : [])];
  const env = withoutCredentials();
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
      "--ignore-scripts",
      "--allow-git=root",
      "--no-audit",
      "--no-fund",
      canonicalPackage + "#" + revision,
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
    throw provenanceError("The global GRAIT executable does not match the verified Git package.");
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
  console.log(
    "Installed GRAIT globally at " + revision + ". Run grait init in your target checkout.",
  );
  return 0;
}
