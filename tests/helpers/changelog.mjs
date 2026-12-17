import { git } from "./git.mjs";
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

const sourceRepository = "rodush/grait";

const excluded = new Set([".git", "node_modules", "dist", ".grait"]);

const changelogPath = "docs/changelog.md";

export const mainVersion = "1.2.3";

export const bumpedVersion = "1.3.0";

export const section = (version, body) => `## ${version}\n\n${body}\n`;

export const changelog = (...sections) => ["# Changelog\n", ...sections].join("\n");

export const olderSection = section("1.2.0", "The older release added a status command.");

export const mainSection = section(mainVersion, "The current release fixed claim output.");

export const mainChangelog = changelog(mainSection, olderSection);

export const notes = {
  mixed: [
    {
      audience: "adopter",
      summary: "The status command accepts a new json output flag.",
      action: "Regenerate the installed workflow files after upgrading.",
    },
    { audience: "adopter", summary: "Claiming an issue no longer fails on an empty board." },
    { audience: "internal", summary: "Extracted the ledger parser into its own module." },
  ],
  corrected: [{ audience: "adopter", summary: "The status command accepts a csv output flag." }],
  internal: [{ audience: "internal", summary: "Extracted the ledger parser into its own module." }],
};

function configure(directory) {
  git(directory, "config", "user.name", "Changelog Test");
  git(directory, "config", "user.email", "changelog@example.test");
  git(directory, "config", "commit.gpgsign", "false");
}

async function editJson(path, edit) {
  const value = JSON.parse(await readFile(path, "utf8"));
  edit(value);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function setVersion(directory, version) {
  await editJson(join(directory, "package.json"), (value) => {
    value.version = version;
    value.graitMinCliVersion = "0.0.1";
  });
  await editJson(join(directory, "package-lock.json"), (value) => {
    value.version = version;
    value.packages[""].version = version;
  });
}

/**
 * Creates a checkout whose main has `mainVersion` and `mainChangelog`, on a candidate branch.
 * @param {object} t - Test context.
 * @param {string} [version] - Candidate package version.
 */
export async function fixture(t, version = mainVersion) {
  const directory = await mkdtemp(join(tmpdir(), "grait-changelog-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "remote");
  await cp(sourceRoot, remote, {
    recursive: true,
    filter: (path) => !excluded.has(relative(sourceRoot, path)),
  });
  const modules = join(sourceRoot, "node_modules");
  git(remote, "init", "--quiet", "--initial-branch=main");
  configure(remote);
  await appendFile(join(remote, ".git/info/exclude"), "\nnode_modules\n");
  await setVersion(remote, mainVersion);
  await writeFile(join(remote, changelogPath), mainChangelog);
  git(remote, "add", "--all");
  git(remote, "commit", "--quiet", "-m", "Current release");

  const root = join(directory, "checkout");
  const remoteUrl = pathToFileURL(remote).href;
  git(directory, "clone", "--quiet", remoteUrl, root);
  configure(root);
  git(root, "switch", "--quiet", "-c", "candidate");
  git(root, "remote", "set-url", "origin", `https://github.com/${sourceRepository}.git`);
  await appendFile(join(root, ".git/info/exclude"), "\nnode_modules\n");
  await symlink(modules, join(root, "node_modules"));
  if (version !== mainVersion) await setVersion(root, version);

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

  const execute = (program, args) => {
    const result = spawnSync(program, args, { cwd: root, env, encoding: "utf8" });
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  };
  return {
    read: () => readFile(join(root, changelogPath), "utf8"),
    write: (contents) => writeFile(join(root, changelogPath), contents),
    async render(input, ...extra) {
      // The notes live outside the checkout: they do not need to be committed.
      const path = join(directory, "notes.json");
      await writeFile(path, `${JSON.stringify(input, null, 2)}\n`);
      return execute(process.execPath, ["scripts/changelog.mjs", path, ...extra]);
    },
    check() {
      // CI builds the local bundle before it runs the checks.
      const built = execute(process.execPath, ["scripts/bundle.mjs"]);
      assert.equal(built.status, 0, built.output);
      return execute("npm", ["run", "check"]);
    },
  };
}

/** Returns the body of each section with the given version heading. */
export function sectionsOf(text, version) {
  return text
    .split(/^## /m)
    .slice(1)
    .filter((part) => part.split("\n", 1)[0].trim() === version)
    .map((part) => part.slice(part.indexOf("\n") + 1));
}

export async function renderEntry(t, input) {
  const checkout = await fixture(t, bumpedVersion);
  const result = await checkout.render(input);
  assert.equal(result.status, 0, result.output);
  const text = await checkout.read();
  const bodies = sectionsOf(text, bumpedVersion);
  assert.equal(bodies.length, 1, "exactly one section for the package version");
  return { checkout, text, body: bodies[0] };
}

export function assertRejected({ status, output }, version) {
  assert.notEqual(status, 0, "npm run check fails");
  assert.match(output, /changelog/i, "the failure names the changelog");
  assert.ok(output.includes(version), "the failure names the version");
}

export const readSource = (path) => readFile(join(sourceRoot, path), "utf8");

export const markdownSection = (text, heading) =>
  text.split(/^(?=#{2,3} )/m).find((part) => heading.test(part.split("\n", 1)[0])) ?? "";
