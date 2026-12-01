import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./lib/setup-process.mjs";

const repository = "rodush/grait";
const packageName = "@rodush/grait";
const registry = "https://npm.pkg.github.com";
const registryOption = `--registry=${registry}`;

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

/** Check the exact release version and distinguish absence from lookup errors. */
async function versionPublished(spec, version) {
  const result = await command(
    "npm",
    ["view", spec, "version", "--json", registryOption, "--prefer-online"],
    { allowFailure: true },
  );
  if (result.code !== 0) {
    const errorCode = npmErrorCode(result);
    if (errorCode === "E404") return false;
    throw new Error(`Could not check ${spec} on GitHub Packages (${errorCode ?? result.code})`);
  }
  const value = JSON.parse(result.stdout);
  if (value !== version && (!Array.isArray(value) || value.length !== 1 || value[0] !== version))
    throw new Error(`Unexpected GitHub Packages response for ${spec}`);
  return true;
}

/** Publish the committed package from a temporary directory with bound source metadata. */
async function publishRevision(revision, manifest, spec) {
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
      JSON.stringify({ ...manifest, graitSourceRevision: revision }, null, 2) + "\n",
    );
    const result = await command(
      "npm",
      ["publish", stage, registryOption, "--ignore-scripts", `--tag=release-${manifest.version}`],
      { cwd: stage, allowFailure: true },
    );
    if (result.code !== 0)
      throw new Error(`Could not publish ${spec} (${npmErrorCode(result) ?? result.code})`);
    console.log(`Published ${spec} from ${revision}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Release only a canonical main push that introduces a reviewed package version. */
async function publish() {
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
    manifest.publishConfig?.registry !== registry ||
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
  if (!NODE_AUTH_TOKEN?.trim())
    throw new Error("GitHub Packages publishing requires NODE_AUTH_TOKEN");
  if (await versionPublished(spec, version)) {
    console.log(`Skipping already published package version ${spec}`);
    return;
  }
  await publishRevision(GITHUB_SHA, manifest, spec);
}

try {
  await publish();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
