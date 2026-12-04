import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Pack a real, fixture-only prebuilt archive without callbacks or registry traffic. */
export async function releaseTarball(root, { manifest, executable, revision }) {
  const staged = join(root, "package-stage");
  const output = join(root, "downloaded");
  await Promise.all([
    mkdir(join(staged, "dist"), { recursive: true }),
    mkdir(output, { recursive: true }),
  ]);
  const { publishConfig, ...packageManifest } = manifest;
  await Promise.all([
    writeFile(
      join(staged, "package.json"),
      JSON.stringify({
        ...packageManifest,
        graitDistribution: "ci-tarball-v1",
        graitSourceRevision: revision,
      }),
    ),
    writeFile(join(staged, "README.md"), "# Fixture distribution\n"),
    writeFile(join(staged, "LICENSE"), "Test License\n"),
    writeFile(join(staged, "dist/cli.mjs"), executable, { mode: 0o755 }),
  ]);
  const result = spawnSync(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--offline",
      "--json",
      "--cache",
      join(root, "npm-cache"),
      "--pack-destination",
      output,
    ],
    {
      cwd: staged,
      env: { PATH: process.env.PATH, HOME: root },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const packed = Array.isArray(report) ? report[0] : report[manifest.name];
  assert.ok(packed?.filename, "npm pack must report the fixture archive");
  return join(output, packed.filename);
}
