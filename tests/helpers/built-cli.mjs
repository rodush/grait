import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Make focused tests runnable from archive snapshots where CI has not yet built the CLI. */
export async function ensureBuiltCLI() {
  const cli = join(root, "dist/cli.mjs");
  const lock = join(root, ".test-cli-build");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(cli) && !existsSync(lock)) return cli;
    const acquired = await mkdir(lock).then(
      () => true,
      (error) => {
        if (error.code !== "EEXIST") throw error;
        return false;
      },
    );
    if (!acquired) {
      await setTimeout(50);
      continue;
    }
    try {
      if (!existsSync(cli)) {
        const result = spawnSync(process.execPath, ["scripts/bundle.mjs"], {
          cwd: root,
          encoding: "utf8",
          timeout: 25_000,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
      }
      return cli;
    } finally {
      await rmdir(lock);
    }
  }
  throw new Error("Timed out waiting for the focused CLI build");
}
