import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const env = { ...process.env, NPM_CONFIG_IGNORE_SCRIPTS: "true" };

export function runDistributionCommand(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60000 });
  assert.ifError(result.error);
  return result;
}

export async function withTemporaryDirectory(fn) {
  const directory = await mkdtemp(join(tmpdir(), "grait-distribution-test-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
