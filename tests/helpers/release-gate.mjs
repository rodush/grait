import { git } from "./git.mjs";
import { rmSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourceRoot = fileURLToPath(new URL("../..", import.meta.url));

export const sourceRepository = "rodush/grait";

export const adopterRepository = "acme/service";

const excluded = new Set([".git", "node_modules", "dist", ".grait"]);

function configure(directory) {
  git(directory, "config", "user.name", "Release Gate Test");
  git(directory, "config", "user.email", "release-gate@example.test");
  git(directory, "config", "commit.gpgsign", "false");
}

function commitAll(directory, message) {
  git(directory, "add", "--all");
  git(directory, "commit", "--quiet", "--allow-empty", "-m", message);
}

async function editJson(path, edit) {
  const value = JSON.parse(await readFile(path, "utf8"));
  edit(value);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  return value;
}

async function setVersion(directory, version) {
  await editJson(join(directory, "package.json"), (value) => {
    value.version = version;
  });
  await editJson(join(directory, "package-lock.json"), (value) => {
    value.version = version;
    value.packages[""].version = version;
  });
}

const setMinimum = (directory, minimum) =>
  editJson(join(directory, "package.json"), (value) => {
    value.graitMinCliVersion = minimum;
  });

async function bump(directory) {
  const { version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  const [major] = version.split(".").map(Number);
  await setVersion(directory, `${major + 1}.0.0`);
}

/** Gives a bumped candidate the changelog entry its version requires. */
async function addChangelogEntry(directory) {
  const { version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  await appendFile(
    join(directory, "docs/changelog.md"),
    `\n## ${version}\n\nThere are no adopter-facing changes. No action is needed.\n`,
  );
}

function run(directory, program, args, env = process.env) {
  return execFileSync(program, args, { cwd: directory, env, encoding: "utf8", stdio: "pipe" });
}

const generateHarnesses = (directory) =>
  run(directory, process.execPath, ["scripts/harnesses.mjs"]);

const changes = {
  async bundle(directory) {
    await appendFile(
      join(directory, "src/cli.mjs"),
      '\nglobalThis.graitReleaseGateFixture = "changed";\n',
    );
  },
  async sharedPolicy(directory) {
    await appendFile(
      join(directory, "automation/policy/shared.md"),
      "\nAn additional delivered policy rule.\n",
    );
  },
  async skill(directory) {
    await appendFile(
      join(directory, "automation/skills/grait-test/SKILL.md"),
      "\nAn additional shipped instruction.\n",
    );
    generateHarnesses(directory);
  },
  async agentDefinitions(directory) {
    await editJson(join(directory, "automation/agents.json"), (value) => {
      const agents = Array.isArray(value) ? value : value.agents;
      agents[0].description += " An additional shipped sentence.";
    });
    generateHarnesses(directory);
  },
  async generatedAdapters(directory) {
    await editJson(join(directory, "workflow.config.json"), (value) => {
      value.tdd.profiles.tester.reasoning = "low";
    });
    generateHarnesses(directory);
    assert.match(
      git(directory, "status", "--porcelain", "--", ".claude", ".codex", ".github", ".agents"),
      /\S/,
      "fixture precondition: the generated adapters changed",
    );
  },
  async controllerRepository(directory) {
    await editJson(join(directory, "workflow.config.json"), (value) => {
      value.controllerRepository = adopterRepository;
    });
  },
  async packageName(directory) {
    for (const [file, rename] of [
      ["package.json", (value) => void (value.name = "@acme/service")],
      [
        "package-lock.json",
        (value) => void (value.name = value.packages[""].name = "@acme/service"),
      ],
    ])
      await editJson(join(directory, file), rename);
  },
  async missingMinimum(directory) {
    await setMinimum(directory, undefined);
  },
  async malformedMinimum(directory) {
    await setMinimum(directory, "0.1");
  },
  async minimumAboveVersion(directory) {
    await setMinimum(directory, "9999.0.0");
  },
  async docs(directory) {
    await mkdir(join(directory, "docs/project"), { recursive: true });
    await writeFile(join(directory, "docs/project/release-gate-note.md"), "# Note\n\nA chore.\n");
  },
};

const sharedHistories = new Map();

/**
 * Builds, once per repository variant and test process, the history every case shares: a copy of
 * this checkout with a previous release and the current release on main. Each case clones it
 * instead of copying the checkout and committing it again.
 * @param {string} repository - Repository named by the copied workflow configuration.
 * @returns {Promise<{remote: string, modules: string, version: string, major: number}>} The
 *   shared remote, the module directory to link, and the current release version.
 */
function sharedHistory(repository) {
  if (!sharedHistories.has(repository))
    sharedHistories.set(repository, buildSharedHistory(repository));
  return sharedHistories.get(repository);
}

async function buildSharedHistory(repository) {
  const directory = await mkdtemp(join(tmpdir(), "grait-release-gate-base-"));
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote");
  await cp(sourceRoot, remote, {
    recursive: true,
    filter: (path) => !excluded.has(relative(sourceRoot, path)),
  });
  const modules = join(sourceRoot, "node_modules");
  if (repository !== sourceRepository)
    await editJson(join(remote, "workflow.config.json"), (value) => {
      value.controllerRepository = repository;
    });
  git(remote, "init", "--quiet", "--initial-branch=main");
  configure(remote);
  await appendFile(join(remote, ".git/info/exclude"), "\nnode_modules\n");
  await symlink(modules, join(remote, "node_modules"));
  const { version } = JSON.parse(await readFile(join(remote, "package.json"), "utf8"));
  await setVersion(remote, "0.0.1");
  // A minimum below every version these histories use, so only the cases that edit it vary it.
  await setMinimum(remote, "0.0.1");
  commitAll(remote, "Previous release");
  await setVersion(remote, version);
  commitAll(remote, "Current release");
  return { remote, modules, version, major: Number(version.split(".")[0]) };
}

/**
 * Builds the source history and a checkout of the candidate branch.
 * @param {object} t - Test context.
 * @param {object} options - Changes merged to main after the release, changes on the candidate,
 *   whether the candidate bumps the version, clone depth, and the owning repository. `version`
 *   sets the candidate version and `mainVersion` the version a merged bump gives main; both
 *   receive the major of the current release. `branch` selects the checked-out
 *   branch, `origin` overrides its remote URL, and `actionsRepository` sets GITHUB_REPOSITORY.
 */
export async function fixture(
  t,
  {
    merged = [],
    candidate = [],
    bumped = false,
    shallow = false,
    repository = sourceRepository,
    version: candidateVersion,
    mainVersion,
    branch = "candidate",
    origin,
    actionsRepository,
  },
) {
  const directory = await mkdtemp(join(tmpdir(), "grait-release-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote");
  const base = await sharedHistory(repository);
  git(directory, "clone", "--quiet", pathToFileURL(base.remote).href, remote);
  configure(remote);
  await appendFile(join(remote, ".git/info/exclude"), "\nnode_modules\n");
  await symlink(base.modules, join(remote, "node_modules"));
  const { version, major, modules } = base;
  for (const name of merged) {
    await changes[name](remote);
    commitAll(remote, `Merge ${name} without a release`);
  }
  git(remote, "switch", "--quiet", "-c", "candidate");
  for (const name of candidate) await changes[name](remote);
  if (bumped) await bump(remote);
  if (candidateVersion) await setVersion(remote, candidateVersion(major, version));
  if (bumped || candidateVersion) await addChangelogEntry(remote);
  commitAll(remote, "Candidate");
  git(remote, "switch", "--quiet", "main");
  const mainTip = mainVersion?.(major, version) ?? version;
  if (mainVersion) {
    await setVersion(remote, mainTip);
    commitAll(remote, "Next release");
  }

  const root = join(directory, "checkout");
  const remoteUrl = pathToFileURL(remote).href;
  git(
    directory,
    "clone",
    "--quiet",
    ...(shallow ? ["--depth", "1"] : []),
    "--branch",
    branch,
    remoteUrl,
    root,
  );
  configure(root);
  git(root, "remote", "set-url", "origin", origin ?? `https://github.com/${repository}.git`);
  await appendFile(join(root, ".git/info/exclude"), "\nnode_modules\n");
  await symlink(modules, join(root, "node_modules"));
  if (shallow) assert.equal(git(root, "rev-parse", "--is-shallow-repository"), "true");

  // Network Git commands resolve the repository URL to the local remote; nothing leaves the disk.
  const bin = join(directory, "bin");
  await mkdir(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = `#!/bin/sh
exec "${realGit}" -c "url.${remoteUrl}.insteadOf=https://github.com/${sourceRepository}.git" -c "url.${remoteUrl}.insteadOf=https://github.com/${sourceRepository}" "$@"
`;
  const networkShim = `#!/bin/sh
for argument in "$@"; do
  case "$argument" in
    fetch|ls-remote|pull|clone) exec "${join(bin, "git-mapped")}" "$@" ;;
  esac
done
exec "${realGit}" "$@"
`;
  await writeFile(join(bin, "git-mapped"), shim);
  await writeFile(join(bin, "git"), networkShim);
  for (const name of ["git", "git-mapped"]) await chmod(join(bin, name), 0o755);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:GITHUB_|GH_|PROJECT_TOKEN$|NODE_TEST_CONTEXT$|npm_)/i.test(name),
    ),
  );
  if (actionsRepository) env.GITHUB_REPOSITORY = actionsRepository;
  Object.assign(env, {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  });
  // CI builds the local bundle before it runs the checks.
  run(root, process.execPath, ["scripts/bundle.mjs"], env);
  const result = spawnSync("npm", ["run", "check"], { cwd: root, env, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`, version, mainTip };
}

export function assertBumpRequired({ status, output, version }) {
  assert.notEqual(status, 0, "npm run check fails without a version bump");
  assert.match(output, /\bbump/i, "the failure asks for a version bump");
  assert.ok(output.includes(version), "the failure names the unbumped version");
}

export function assertIncreaseRequired({ status, output, mainTip }) {
  assert.notEqual(status, 0, "npm run check fails for a version not above the main version");
  assert.match(output, /\bbump/i, "the failure asks for a version bump");
  assert.ok(output.includes(mainTip), "the failure names the version at the main tip");
}

export function assertStillGated({ status, output }) {
  assert.notEqual(status, 0, "editing candidate files does not switch the release gate off");
  assert.match(
    output,
    /\bbump|controllerRepository|package name|@rodush\/grait/i,
    "the failure comes from the release gate",
  );
}

export function assertMinimumRequired({ status, output }) {
  assert.notEqual(status, 0, "npm run check fails for an unusable minimum CLI version");
  assert.match(output, /graitMinCliVersion/, "the failure names the field");
}

export function assertPassed({ status, output }) {
  assert.equal(status, 0, output);
}
