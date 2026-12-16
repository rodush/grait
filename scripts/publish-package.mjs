import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ciTarball, fullSha, registryVersion, repository } from "./lib/package-distribution.mjs";
import { command } from "./lib/setup-process.mjs";
import { NPM_FLAGS, NPM_REGISTRIES, PACKAGE_NAME } from "./lib/constants.mjs";

/** Command-line options that only `publish-package` accepts. */
const PUBLISH_OPTIONS = Object.freeze({ REGISTRY: "registry", TARBALL: "tarball" });

/** Read the package metadata committed at an exact revision. */
async function manifestAt(revision) {
  const { stdout } = await command("git", ["show", `${revision}:package.json`]);
  return JSON.parse(stdout);
}

/** Return the first parent SHA, including from the header of a shallow checkout. */
async function firstParent(revision) {
  const { stdout } = await command("git", ["cat-file", "commit", revision]);
  return stdout.split("\n\n", 1)[0].match(/^parent ([0-9a-f]{40})$/m)?.[1];
}

/** Extract npm's error code without printing registry response details. */
function npmErrorCode({ stdout, stderr }) {
  try {
    const code = JSON.parse(stdout)?.error?.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)) return code;
  } catch {
    // npm may emit a plain-text diagnostic instead of JSON.
  }
  return stderr.match(/^npm (?:error|ERR!) code ([A-Z][A-Z0-9_]+)$/m)?.[1];
}

/**
 * Checks the exact release version and distinguishes absence from lookup errors.
 * @param {string} spec - Exact package specification.
 * @param {string} version - Expected version.
 * @param {string} registry - Selected publication registry.
 * @returns {Promise<boolean>} Whether this exact version is already present.
 */
async function versionPublished(spec, version, registry) {
  const result = await command(
    "npm",
    [
      "view",
      spec,
      "version",
      NPM_FLAGS.JSON,
      `${NPM_FLAGS.REGISTRY}=${registry}`,
      NPM_FLAGS.PREFER_ONLINE,
    ],
    { allowFailure: true },
  );
  if (result.code !== 0) {
    const errorCode = npmErrorCode(result);
    if (errorCode === "E404") return false;
    throw new Error(`Could not check ${spec} on ${registry} (${errorCode ?? result.code})`);
  }
  const value = JSON.parse(result.stdout);
  if (value !== version && (!Array.isArray(value) || value.length !== 1 || value[0] !== version))
    throw new Error(`Unexpected ${registry} response for ${spec}`);
  return true;
}

/**
 * Publishes the downloaded build archive after checking its release identity.
 * @param {string} tarball - Path to the CI artifact.
 * @param {string} revision - Validated source commit SHA.
 * @param {string} version - Committed version.
 * @param {string} registry - Selected publication registry.
 * @returns {Promise<void>} Resolves after npm accepts the archive.
 */
async function publishTarball(tarball, revision, version, registry) {
  if (!tarball) throw new Error("Provide the tested CI artifact with --tarball");
  const path = resolve(tarball);
  const { stdout } = await command("tar", ["-xOf", path, "package/package.json"]);
  const packed = JSON.parse(stdout);
  if (
    packed.name !== PACKAGE_NAME ||
    packed.version !== version ||
    packed.graitSourceRevision !== revision ||
    packed.graitDistribution !== ciTarball ||
    packed.publishConfig?.registry ||
    packed.private
  )
    throw new Error("The tested archive does not match the canonical GRAIT release");

  const result = await command(
    "npm",
    [
      "publish",
      path,
      `${NPM_FLAGS.REGISTRY}=${registry}`,
      NPM_FLAGS.IGNORE_SCRIPTS,
      `--tag=release-${version}`,
      ...(registry === NPM_REGISTRIES.PUBLIC ? ["--access=public", "--provenance"] : []),
    ],
    { allowFailure: true },
  );
  const spec = `${PACKAGE_NAME}@${version}`;
  if (result.code !== 0)
    throw new Error(`Could not publish ${spec} (${npmErrorCode(result) ?? result.code})`);
  console.log(`Published ${spec} from ${revision}`);
}

/**
 * Releases only a canonical main push that introduces a reviewed package version.
 * @returns {Promise<void>}
 */
async function publish() {
  const { values } = parseArgs({
    options: {
      [PUBLISH_OPTIONS.REGISTRY]: { type: "string", default: NPM_REGISTRIES.GITHUB_PACKAGES },
      [PUBLISH_OPTIONS.TARBALL]: { type: "string" },
    },
  });
  const { [PUBLISH_OPTIONS.REGISTRY]: registry } = values;
  if (registry !== NPM_REGISTRIES.GITHUB_PACKAGES && registry !== NPM_REGISTRIES.PUBLIC)
    throw new Error("Unrecognized GRAIT publication registry");
  const { GITHUB_REPOSITORY, GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, NODE_AUTH_TOKEN } =
    process.env;
  if (
    GITHUB_REPOSITORY !== repository ||
    GITHUB_EVENT_NAME !== "push" ||
    GITHUB_REF !== "refs/heads/main"
  )
    throw new Error(`Publishing requires a push to main in ${repository}`);
  const { stdout: head } = await command("git", ["rev-parse", "HEAD"]);
  if (!fullSha.test(GITHUB_SHA ?? "") || head.trim() !== GITHUB_SHA)
    throw new Error("Publish checkout does not match the validated GitHub commit");

  const manifest = await manifestAt(GITHUB_SHA);
  const { name, version } = manifest;
  if (
    name !== PACKAGE_NAME ||
    typeof version !== "string" ||
    !registryVersion.test(version) ||
    manifest.private
  )
    throw new Error("Invalid GRAIT release package metadata");

  const spec = `${name}@${version}`;
  const parent = await firstParent(GITHUB_SHA);
  const previous = parent && (await manifestAt(parent));
  if (previous?.name === name && previous.version === version) {
    console.log(`Skipping unchanged package version ${spec}`);
    return;
  }
  if (registry === NPM_REGISTRIES.GITHUB_PACKAGES && !NODE_AUTH_TOKEN?.trim())
    throw new Error("GitHub Packages publishing requires NODE_AUTH_TOKEN");
  if (await versionPublished(spec, version, registry)) {
    console.log(`Skipping already published package version ${spec} on ${registry}`);
    return;
  }
  await publishTarball(values[PUBLISH_OPTIONS.TARBALL], GITHUB_SHA, version, registry);
}

try {
  await publish();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
