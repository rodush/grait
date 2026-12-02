import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const revision = "a1".repeat(20);

test("installed init previews compact plans and shows artifact patches only on request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "grait-init-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "project");
  const cli = join(root, "node_modules/grait/dist/cli.mjs");
  await mkdir(target);
  await mkdir(dirname(cli), { recursive: true });
  await copyFile(new URL("../dist/cli.mjs", import.meta.url), cli);
  await writeFile(
    join(root, "node_modules/.package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/grait": { resolved: "git+https://github.com/rodush/grait.git#" + revision },
      },
    }),
  );
  await writeFile(join(target, "AGENTS.md"), "# Application instructions\n");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const git = (...args) => execFileSync("git", args, { cwd: target, env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("add", "AGENTS.md");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=tests@example.invalid",
    "commit",
    "-qm",
    "Fixture",
  );
  const head = git("rev-parse", "HEAD");
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: target,
      env,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const preview = ["init", "--plan", "--repo", "acme/service", "--harness", "codex"];
  const plan = run(...preview);
  assert.match(plan, /\binit(?:ializ\w*)?\b/i);
  assert.ok(plan.includes(run("--version")));
  const workflowPin = new RegExp("(?:workflow|validation)[^\\n]*" + revision, "i");
  assert.match(plan, workflowPin);
  assert.match(plan, /\badd(?:ed|itions)?\b[\s\S]*\.github\/workflows\/grait\.yml/i);
  assert.match(plan, /\bchang(?:e|ed|es)\b[\s\S]*AGENTS\.md/i);
  assert.doesNotMatch(plan, /^(?:--- |[+]{3} |@@)|grait:policy:start/m);

  const patch = run(...preview, "--show-diff");
  assert.match(patch, /^@@/m);
  assert.match(patch, /^[+].*grait:policy:start/m);
  assert.match(patch, workflowPin);
  assert.match(run("init", "--help"), /--show-diff/);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(existsSync(join(target, ".git/grait-setup")), false);
});
