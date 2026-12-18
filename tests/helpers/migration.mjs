import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applicationFiles } from "./cli-adoption-fixture.mjs";

export const source = fileURLToPath(new URL("../..", import.meta.url));

const canonical = "https://github.com/rodush/grait.git";

export const adoptingRepo = "acme/service";

const origin = `https://github.com/${adoptingRepo}.git`;

export const revision = "a1".repeat(20);

export const installation = ".grait/installation.json";

const session = ".git/grait-setup/session.json";

export const legacyRunner = "scripts/setup.mjs";

export const legacyWorkflow = ".github/workflows/ci.yml";

export const legacyDependency = "scripts/lib/entrypoint.mjs";

export const codexSettings = ".codex/config.toml";

export const application = {
  "app/main.py": "print('app')\n",
  "package.json": '{"name":"app","scripts":{"test":"python -m unittest"}}\n',
  "package-lock.json": '{"name":"app","lockfileVersion":3,"packages":{}}\n',
  ".github/workflows/application.yml": "name: Application\non: [push]\njobs: {}\n",
  ".github/CODEOWNERS": "* @operator\n/app/ @team-owner\n",
};

async function writeFileWithParentDirectories(root, path, content, options) {
  const destination = join(root, path);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, content, options);
}

export async function createMigrationFixture(
  t,
  { customized = {}, verifiedPackage = true, stockWorkflow = false, distribution, stack } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "grait-migrate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "home");
  const baseline = join(directory, "template");
  const target = join(directory, "target");
  const installed = join(directory, "package", "node_modules");
  const entry = distribution
    ? await distribution.install(distribution.initial)
    : join(installed, "grait/dist/cli.mjs");
  const version = JSON.parse(await readFile(join(source, "package.json"), "utf8")).version;
  for (const path of [home, baseline, dirname(entry)]) await mkdir(path, { recursive: true });
  if (!distribution) await copyFile(join(source, "dist/cli.mjs"), entry);
  if (!distribution && verifiedPackage)
    await writeFileWithParentDirectories(
      installed,
      ".package-lock.json",
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "node_modules/grait": {
            version,
            resolved: `git+${canonical}#${revision}`,
          },
        },
      }),
    );

  const env = distribution?.env ?? {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = (cwd) => {
    git(cwd, "add", "--all");
    git(
      cwd,
      "-c",
      "user.name=GRAIT Tests",
      "-c",
      "user.email=tests@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git(cwd, "rev-parse", "HEAD");
  };
  git(baseline, "init", "-q", "--initial-branch=main");
  for (const path of [
    legacyRunner,
    legacyDependency,
    codexSettings,
    "scripts/bootstrap.mjs",
    "scripts/check.mjs",
    "automation/agents.json",
    "AGENTS.md",
    "workflow.config.json",
    "package.json",
  ]) {
    await writeFileWithParentDirectories(baseline, path, await readFile(join(source, path)));
  }
  const toolingOnlyWorkflow = `name: Template CI
on: [push, pull_request]
jobs:
  validate:
    name: Template validation
    runs-on: ubuntu-latest
    steps:
      - run: node ${legacyDependency}
`;
  await writeFileWithParentDirectories(
    baseline,
    legacyWorkflow,
    stockWorkflow ? await readFile(join(source, legacyWorkflow), "utf8") : toolingOnlyWorkflow,
  );
  const legacyRevision = commit(baseline);
  if (distribution) {
    distribution.includeLegacyTemplate(baseline, legacyRevision);
  } else {
    for (const url of [
      canonical,
      "https://github.com/rodush/grait",
      "git@github.com:rodush/grait.git",
      "ssh://git@github.com/rodush/grait.git",
    ]) {
      git(baseline, "config", "--global", "--add", `url.${baseline}.insteadOf`, url);
    }
  }
  git(directory, "clone", "-q", "--no-hardlinks", baseline, target);
  git(target, "remote", "set-url", "origin", origin);

  const config = {
    ...JSON.parse(await readFile(join(source, "workflow.config.json"), "utf8")),
    controllerRepository: adoptingRepo,
    humanOperators: ["operator"],
    applicationMarker: "keep project configuration",
  };
  const projectFiles = stack ? applicationFiles(stack) : { ...application, ...customized };
  for (const [path, content] of Object.entries(projectFiles))
    await writeFileWithParentDirectories(target, path, content);
  if (stack && !Object.hasOwn(stack.files, "package.json")) await rm(join(target, "package.json"));
  await writeFileWithParentDirectories(
    target,
    "workflow.config.json",
    JSON.stringify(config, null, 2) + "\n",
  );
  const head = commit(target);

  const app = (role, id) => ({
    id,
    name: `existing-${role}`,
    slug: `existing-${role}`,
    clientId: `client-${role}`,
    botUserId: id + 1000,
    pem: "-----BEGIN TEST FIXTURE-----\nfixture-credential\n-----END TEST FIXTURE-----\n",
  });
  const checkpoint = {
    version: 1,
    repo: adoptingRepo,
    enabled: true,
    project: { id: "existing-project", owner: "acme", number: 9 },
    apps: { writer: app("writer", 100), reviewer: app("reviewer", 200) },
  };
  await mkdir(join(target, dirname(session)), { mode: 0o700 });
  await writeFileWithParentDirectories(
    target,
    session,
    JSON.stringify(checkpoint, null, 2) + "\n",
    {
      mode: 0o600,
    },
  );

  // Only Git's rewritten template transport is available. Repository and Project
  // provisioning would call a real service, so fail and record those attempts.
  const accessLog = join(directory, "remote-access");
  await writeFileWithParentDirectories(
    directory,
    "bin/gh",
    `#!/bin/sh\necho gh >> "${accessLog}"\nexit 1\n`,
    { mode: 0o700 },
  );
  const preload = join(directory, "deny-live-api.mjs");
  await writeFileWithParentDirectories(
    directory,
    "deny-live-api.mjs",
    `import { appendFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
if (process.env.GRAIT_FIXTURE_INTERRUPT_MIGRATION === "1") {
  const rename = fs.rename;
  fs.rename = async (before, after) => {
    await rename(before, after);
    if (after === ${JSON.stringify(join(target, installation))}) process.exit(87);
  };
  syncBuiltinESMExports();
}
globalThis.fetch = () => {
  appendFileSync(${JSON.stringify(accessLog)}, "fetch\\n");
  throw new Error("Live API disabled in migration fixture");
};\n`,
  );
  const run = (program, args, cwd = target, environment = env) => {
    const result = spawnSync(program, args, { cwd, env: environment, encoding: "utf8" });
    if (result.error || result.signal)
      throw result.error || new Error("Fixture command interrupted");
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const invoke = (args, environment = {}) =>
    run(
      process.execPath,
      ["--import", preload, entry, "--cwd", join(target, "app"), ...args],
      directory,
      { ...env, PATH: join(directory, "bin") + ":" + env.PATH, ...environment },
    );
  const cli = (...args) => invoke(args);
  const migration = ["migrate", "--revision", revision, "--legacy-revision", legacyRevision];
  return {
    run: cli,
    target,
    legacyRevision,
    exists: (path) => existsSync(join(target, path)),
    read: (path) => readFile(join(target, path), "utf8"),
    status: () => git(target, "status", "--porcelain", "--untracked-files=all"),
    migrate: (...args) => cli(...migration, ...args),
    interruptMigration: () =>
      invoke([...migration, "--yes"], { GRAIT_FIXTURE_INTERRUPT_MIGRATION: "1" }),
    validate: () => cli("validate"),
    checkApplication: () => run("npm", ["run", "--silent", "check"]),
    testApplication: () => run("npm", ["test", "--silent"]),
    runFromScriptsDirectory: () =>
      run(process.execPath, [basename(legacyDependency)], join(target, dirname(legacyDependency))),
    async workflows() {
      const directory = join(target, ".github/workflows");
      const files = (await readdir(directory)).filter((name) => /\.ya?ml$/.test(name));
      return Promise.all(files.map((file) => readFile(join(directory, file), "utf8")));
    },
    async assertPreserved() {
      assert.equal(git(target, "rev-parse", "HEAD"), head, "Migration preserves Git history");
      assert.equal(
        git(target, "diff", "--cached", "--name-only"),
        "",
        "Migration leaves the Git index to the operator",
      );
      assert.equal(git(target, "remote", "get-url", "origin"), origin);
      for (const [path, content] of Object.entries(projectFiles)) {
        if (path !== "AGENTS.md" && path !== codexSettings)
          assert.equal(await readFile(join(target, path), "utf8"), content, path);
      }
      assert.deepEqual(
        JSON.parse(await readFile(join(target, "workflow.config.json"), "utf8")),
        config,
      );
      assert.deepEqual(JSON.parse(await readFile(join(target, session), "utf8")), checkpoint);
      assert.equal((await lstat(join(target, session))).mode & 0o777, 0o600);
      assert.equal(
        existsSync(accessLog),
        false,
        "Migration leaves Project and publishing services alone",
      );
    },
  };
}

export function assertSuccess(result) {
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /fixture-credential/);
}
