import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ciTarball, fullSha, packageName, registryVersion } from "./lib/package-distribution.mjs";
import { command, withoutCredentials } from "./lib/setup-process.mjs";

const packedFiles = ["LICENSE", "README.md", "dist/cli.mjs", "package.json"];

/**
 * Packs the existing build for the selected checkout and tests an isolated installation.
 * @returns {Promise<void>} Resolves after the smoke-tested archive is in its final location.
 */
async function pack() {
  const { values } = parseArgs({
    options: { revision: { type: "string" }, output: { type: "string" } },
  });
  const { revision, output } = values;
  const { stdout: head } = await command("git", ["rev-parse", "HEAD"]);
  if (!fullSha.test(revision ?? "") || head.trim() !== revision || !output)
    throw new Error("Provide --output and --revision matching the checked-out source SHA");
  const { stdout: source } = await command("git", ["show", `${revision}:package.json`]);
  const manifest = JSON.parse(source);
  if (
    manifest.name !== packageName ||
    !registryVersion.test(manifest.version ?? "") ||
    manifest.graitDistribution !== ciTarball ||
    manifest.private
  )
    throw new Error("Invalid GRAIT source package metadata");

  const archive = resolve(output);
  await mkdir(dirname(archive), { recursive: true });
  const temporary = await mkdtemp(join(dirname(archive), ".grait-pack-"));
  const env = withoutCredentials();
  delete env.NODE_AUTH_TOKEN;
  delete env.NPM_TOKEN;
  try {
    const stage = join(temporary, "package");
    await mkdir(join(stage, "dist"), { recursive: true });
    await Promise.all(
      packedFiles
        .filter((file) => file !== "package.json")
        .map((file) => copyFile(file, join(stage, file))),
    );
    delete manifest.publishConfig;
    manifest.graitSourceRevision = revision;
    await writeFile(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");

    const { stdout } = await command(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", temporary],
      { cwd: stage, env },
    );
    const result = JSON.parse(stdout);
    const packed = Array.isArray(result) ? result[0] : result[packageName];
    if (!packed || packed.name !== packageName || packed.version !== manifest.version)
      throw new Error("npm did not report the expected GRAIT archive");
    const files = packed.files.map(({ path }) => path).sort();
    if (files.join("\n") !== packedFiles.join("\n"))
      throw new Error("The packed GRAIT release contains unexpected or missing files");

    const tarball = join(temporary, packed.filename);
    const prefix = join(temporary, "smoke");
    await command(
      "npm",
      [
        "install",
        "--prefix",
        prefix,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        tarball,
      ],
      { cwd: temporary, env },
    );
    const { stdout: installedVersion } = await command(
      process.execPath,
      [join(prefix, "node_modules", ".bin", "grait"), "--version"],
      { cwd: temporary, env },
    );
    if (installedVersion.trim() !== manifest.version)
      throw new Error("The installed GRAIT executable did not report the packed version");
    await rename(tarball, archive);
    console.log(`Smoke-tested ${packageName}@${manifest.version} from ${revision}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

pack().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
