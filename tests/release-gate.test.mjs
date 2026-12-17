/**
 * Acceptance tests for the release gate reached through `npm run check`. Each case copies this
 * checkout into a disposable Git history: an older version, then the released version on main.
 */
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

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceRepository = "rodush/grait";
const excluded = new Set([".git", "node_modules", "dist", ".grait"]);

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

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

async function bump(directory) {
  const { version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  const [major] = version.split(".").map(Number);
  await setVersion(directory, `${major + 1}.0.0`);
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
  async docs(directory) {
    await mkdir(join(directory, "docs/project"), { recursive: true });
    await writeFile(join(directory, "docs/project/release-gate-note.md"), "# Note\n\nA chore.\n");
  },
};

/**
 * Builds the source history and a checkout of the candidate branch.
 * @param {object} t - Test context.
 * @param {object} options - Changes merged to main after the release, changes on the candidate,
 *   whether the candidate bumps the version, clone depth, and the owning repository.
 */
async function fixture(
  t,
  { merged = [], candidate = [], bumped = false, shallow = false, repository = sourceRepository },
) {
  const directory = await mkdtemp(join(tmpdir(), "grait-release-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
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
  commitAll(remote, "Previous release");
  await setVersion(remote, version);
  commitAll(remote, "Current release");
  for (const name of merged) {
    await changes[name](remote);
    commitAll(remote, `Merge ${name} without a release`);
  }
  git(remote, "switch", "--quiet", "-c", "candidate");
  for (const name of candidate) await changes[name](remote);
  if (bumped) await bump(remote);
  commitAll(remote, "Candidate");
  git(remote, "switch", "--quiet", "main");

  const root = join(directory, "checkout");
  const remoteUrl = pathToFileURL(remote).href;
  git(
    directory,
    "clone",
    "--quiet",
    ...(shallow ? ["--depth", "1"] : []),
    "--branch",
    "candidate",
    remoteUrl,
    root,
  );
  configure(root);
  git(root, "remote", "set-url", "origin", `https://github.com/${repository}.git`);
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
  Object.assign(env, {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  });
  // CI builds the local bundle before it runs the checks.
  run(root, process.execPath, ["scripts/bundle.mjs"], env);
  const result = spawnSync("npm", ["run", "check"], { cwd: root, env, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`, version };
}

function assertBumpRequired({ status, output, version }) {
  assert.notEqual(status, 0, "npm run check fails without a version bump");
  assert.match(output, /\bbump/i, "the failure asks for a version bump");
  assert.ok(output.includes(version), "the failure names the unbumped version");
}

function assertPassed({ status, output }) {
  assert.equal(status, 0, output);
}

const cases = [
  ["passes for a candidate identical to the release", {}, assertPassed],
  ["passes for a docs-only chore without a bump", { candidate: ["docs"] }, assertPassed],
  ["fails when the bundle changes without a bump", { candidate: ["bundle"] }, assertBumpRequired],
  [
    "passes when the bundle changes with a bump",
    { candidate: ["bundle"], bumped: true },
    assertPassed,
  ],
  [
    "fails when delivered policy changes without a bump",
    { candidate: ["sharedPolicy"] },
    assertBumpRequired,
  ],
  [
    "fails when a shipped skill changes without a bump",
    { candidate: ["skill"] },
    assertBumpRequired,
  ],
  [
    "passes when a shipped skill changes with a bump",
    { candidate: ["skill"], bumped: true },
    assertPassed,
  ],
  [
    "fails when shipped agent definitions change without a bump",
    { candidate: ["agentDefinitions"] },
    assertBumpRequired,
  ],
  [
    "fails when only generated harness adapters change without a bump",
    { candidate: ["generatedAdapters"] },
    assertBumpRequired,
  ],
  [
    "compares with the release rather than the latest main commit",
    { merged: ["skill"], candidate: ["docs"] },
    assertBumpRequired,
  ],
  [
    "fails in a depth-1 checkout when a shipped skill changes without a bump",
    { candidate: ["skill"], shallow: true },
    assertBumpRequired,
  ],
  [
    "passes in a depth-1 checkout for a docs-only chore after merges without a release",
    { merged: ["docs"], shallow: true },
    assertPassed,
  ],
  [
    "passes in a depth-1 checkout when the bundle changes with a bump",
    { candidate: ["bundle"], bumped: true, shallow: true },
    assertPassed,
  ],
  ["is scoped to rodush/grait", { candidate: ["skill"], repository: "acme/service" }, assertPassed],
];

for (const [name, options, verify] of cases)
  test(`the release gate ${name}`, async (t) => verify(await fixture(t, options)));
