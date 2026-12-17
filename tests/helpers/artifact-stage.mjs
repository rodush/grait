import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const moduleUrl = new URL("../../src/artifact-stage.mjs", import.meta.url);

export async function api() {
  assert.equal(
    await access(moduleUrl).then(
      () => true,
      () => false,
    ),
    true,
    "The public staged-artifact API must exist",
  );
  return import(moduleUrl.href);
}

export async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-artifact-acceptance-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "project");
  const stateDirectory = join(directory, "private");
  await mkdir(root);
  return { root, stateDirectory, directory };
}

export async function contents(root, path) {
  return readFile(join(root, path), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
