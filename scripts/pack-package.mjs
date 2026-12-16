import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ciTarball, fullSha, registryVersion } from "./lib/package-distribution.mjs";
import { command, withoutCredentials } from "./lib/setup-process.mjs";
import { CLI_OPTIONS, PACKAGE_BASENAME, PACKAGE_NAME } from "./lib/constants.mjs";

/** Command-line options that only `pack-package` accepts. */
const PACK_OPTIONS = Object.freeze({ OUTPUT: "output" });

/**
 * Packs the existing build for the selected checkout and tests an isolated installation.
 * @returns {Promise<void>} Resolves after the smoke-tested archive is in its final location.
 */
async function pack() {
  const { values } = parseArgs({
    options: {
      [CLI_OPTIONS.REVISION]: { type: "string" },
      [PACK_OPTIONS.OUTPUT]: { type: "string" },
    },
  });
  const { [CLI_OPTIONS.REVISION]: revision, [PACK_OPTIONS.OUTPUT]: output } = values;
  const { stdout: head } = await command("git", ["rev-parse", "HEAD"]);
  if (!fullSha.test(revision ?? "") || head.trim() !== revision || !output)
    throw new Error("Provide --output and --revision matching the checked-out source SHA");
  const { stdout: source } = await command("git", ["show", `${revision}:package.json`]);
  const manifest = JSON.parse(source);
  const cliEntry = manifest.bin?.[PACKAGE_BASENAME];
  if (
    manifest.name !== PACKAGE_NAME ||
    typeof cliEntry !== "string" ||
    !registryVersion.test(manifest.version ?? "") ||
    manifest.graitDistribution !== ciTarball ||
    manifest.private
  )
    throw new Error("Invalid GRAIT source package metadata");
  const packedFiles = ["LICENSE", "README.md", cliEntry, "package.json"];

  const archive = resolve(output);
  await mkdir(dirname(archive), { recursive: true });
  const temporary = await mkdtemp(join(dirname(archive), ".grait-pack-"));
  const env = withoutCredentials();
  delete env.NODE_AUTH_TOKEN;
  delete env.NPM_TOKEN;
  try {
    const stage = join(temporary, "package");
    await mkdir(join(stage, dirname(cliEntry)), { recursive: true });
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
    const packed = Array.isArray(result) ? result[0] : result[PACKAGE_NAME];
    if (!packed || packed.name !== PACKAGE_NAME || packed.version !== manifest.version)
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
      [join(prefix, "node_modules", ".bin", PACKAGE_BASENAME), "--version"],
      { cwd: temporary, env },
    );
    if (installedVersion.trim() !== manifest.version)
      throw new Error("The installed GRAIT executable did not report the packed version");
    await rename(tarball, archive);
    console.log(`Smoke-tested ${PACKAGE_NAME}@${manifest.version} from ${revision}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

pack().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
