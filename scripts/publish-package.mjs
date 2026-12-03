import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { command } from "./lib/setup-process.mjs";

const repository = "rodush/grait";
const packageName = "@rodush/grait";
const githubPackages = "https://npm.pkg.github.com";
const publicNpm = "https://registry.npmjs.org";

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
    ["view", spec, "version", "--json", `--registry=${registry}`, "--prefer-online"],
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
 * Publishes the committed package from a temporary directory with bound source metadata.
 * @param {string} revision - Validated source commit SHA.
 * @param {object} manifest - Committed package manifest.
 * @param {string} spec - Exact package specification.
 * @param {string} registry - Selected publication registry.
 * @returns {Promise<void>}
 */
async function publishRevision(revision, manifest, spec, registry) {
  const temporary = await mkdtemp(join(tmpdir(), "grait-npm-publish-"));
  try {
    const stage = join(temporary, "package");
    const archive = join(temporary, "source.tar");
    await mkdir(stage);
    await command("git", [
      "archive",
      "--format=tar",
      `--output=${archive}`,
      revision,
      "package.json",
      "README.md",
      "LICENSE",
      "dist",
    ]);
    await command("tar", ["-xf", archive, "-C", stage]);
    await writeFile(
      join(stage, "package.json"),
      JSON.stringify(
        {
          ...manifest,
          publishConfig: { ...manifest.publishConfig, registry },
          graitSourceRevision: revision,
        },
        null,
        2,
      ) + "\n",
    );
    const result = await command(
      "npm",
      [
        "publish",
        stage,
        `--registry=${registry}`,
        "--ignore-scripts",
        `--tag=release-${manifest.version}`,
        ...(registry === publicNpm ? ["--access=public", "--provenance"] : []),
      ],
      { cwd: stage, allowFailure: true },
    );
    if (result.code !== 0)
      throw new Error(`Could not publish ${spec} (${npmErrorCode(result) ?? result.code})`);
    console.log(`Published ${spec} from ${revision}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Releases only a canonical main push that introduces a reviewed package version.
 * @returns {Promise<void>}
 */
async function publish() {
  const { values } = parseArgs({
    options: { registry: { type: "string", default: githubPackages } },
  });
  const { registry } = values;
  if (registry !== githubPackages && registry !== publicNpm)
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
  if (!/^[0-9a-f]{40}$/.test(GITHUB_SHA ?? "") || head.trim() !== GITHUB_SHA)
    throw new Error("Publish checkout does not match the validated GitHub commit");

  const manifest = await manifestAt(GITHUB_SHA);
  const { name, version } = manifest;
  if (
    name !== packageName ||
    typeof version !== "string" ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(version) ||
    manifest.publishConfig?.registry !== githubPackages ||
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
  if (registry === githubPackages && !NODE_AUTH_TOKEN?.trim())
    throw new Error("GitHub Packages publishing requires NODE_AUTH_TOKEN");
  if (await versionPublished(spec, version, registry)) {
    console.log(`Skipping already published package version ${spec} on ${registry}`);
    return;
  }
  await publishRevision(GITHUB_SHA, manifest, spec, registry);
}

try {
  await publish();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
