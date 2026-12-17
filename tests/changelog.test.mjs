/**
 * Acceptance tests for the adopter-facing changelog: the source-repository renderer and its
 * enforcement in `npm run check`. Each case copies this checkout into a disposable Git history.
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
const changelogPath = "docs/changelog.md";
const mainVersion = "1.2.3";
const bumpedVersion = "1.3.0";

const section = (version, body) => `## ${version}\n\n${body}\n`;
const changelog = (...sections) => ["# Changelog\n", ...sections].join("\n");
const olderSection = section("1.2.0", "The older release added a status command.");
const mainSection = section(mainVersion, "The current release fixed claim output.");
const mainChangelog = changelog(mainSection, olderSection);
const entry = section(bumpedVersion, "Adds a `--json` flag to the status command.");

const notes = {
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

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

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
async function fixture(t, version = mainVersion) {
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
function sectionsOf(text, version) {
  return text
    .split(/^## /m)
    .slice(1)
    .filter((part) => part.split("\n", 1)[0].trim() === version)
    .map((part) => part.slice(part.indexOf("\n") + 1));
}

async function renderEntry(t, input) {
  const checkout = await fixture(t, bumpedVersion);
  const result = await checkout.render(input);
  assert.equal(result.status, 0, result.output);
  const text = await checkout.read();
  const bodies = sectionsOf(text, bumpedVersion);
  assert.equal(bodies.length, 1, "exactly one section for the package version");
  return { checkout, text, body: bodies[0] };
}

test("changelog script renders a section headed by the package.json version", async (t) => {
  await renderEntry(t, notes.mixed);
});

test("changelog script links the section to that version's public npm page", async (t) => {
  const { body } = await renderEntry(t, notes.mixed);
  assert.ok(body.includes(`https://www.npmjs.com/package/@rodush/grait/v/${bumpedVersion}`));
});

test("changelog script includes adopter-facing summaries and required actions", async (t) => {
  const { body } = await renderEntry(t, notes.mixed);
  for (const { summary, action } of notes.mixed.filter((note) => note.audience === "adopter")) {
    assert.ok(body.includes(summary));
    if (action) assert.ok(body.includes(action));
  }
});

test("changelog script omits internal notes", async (t) => {
  const { text } = await renderEntry(t, notes.mixed);
  assert.ok(!text.includes(notes.internal[0].summary));
});

test("changelog script places the new version first and preserves earlier sections", async (t) => {
  const { text } = await renderEntry(t, notes.mixed);
  assert.equal(text.match(/^## (.+)$/m)?.[1], bumpedVersion);
  assert.ok(text.startsWith("# Changelog\n"), "the document title stays first");
  assert.ok(text.endsWith(`${mainSection}\n${olderSection}`), "earlier sections are unchanged");
});

test("changelog script states that an internal-only bump needs no action", async (t) => {
  const { body } = await renderEntry(t, notes.internal);
  assert.match(body, /no adopter-facing changes/i);
  assert.match(body, /no action (is )?(needed|required)/i);
  assert.ok(!body.includes(notes.internal[0].summary));
});

test("changelog script rerun with the same notes is byte-for-byte unchanged", async (t) => {
  const { checkout, text } = await renderEntry(t, notes.mixed);
  const rerun = await checkout.render(notes.mixed);
  assert.equal(rerun.status, 0, rerun.output);
  assert.equal(await checkout.read(), text);
});

test("changelog script rerun with corrected notes replaces that version's section", async (t) => {
  const { checkout } = await renderEntry(t, notes.mixed);
  const rerun = await checkout.render(notes.corrected);
  assert.equal(rerun.status, 0, rerun.output);
  const text = await checkout.read();
  const bodies = sectionsOf(text, bumpedVersion);
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes(notes.corrected[0].summary));
  for (const { summary } of notes.mixed) assert.ok(!text.includes(summary));
  assert.ok(text.endsWith(`${mainSection}\n${olderSection}`), "earlier sections are unchanged");
});

test("changelog script writes nothing when the version equals the one on main", async (t) => {
  const checkout = await fixture(t);
  const result = await checkout.render(notes.mixed);
  assert.equal(result.status, 0, result.output);
  assert.equal(await checkout.read(), mainChangelog);
});

test("changelog script does not take the version from an argument", async (t) => {
  const { checkout, text } = await renderEntry(t, notes.mixed);
  const result = await checkout.render(notes.mixed, "9.9.9");
  assert.notEqual(result.status, 0, "an extra version argument is rejected");
  assert.equal(await checkout.read(), text);
});

for (const [name, input] of [
  ["an unknown audience", [{ audience: "everyone", summary: "Something changed." }]],
  ["an adopter note without a summary", [{ audience: "adopter" }]],
])
  test(`changelog script rejects ${name} without writing`, async (t) => {
    const { checkout, text } = await renderEntry(t, notes.mixed);
    const result = await checkout.render(input);
    assert.notEqual(result.status, 0, "invalid notes fail");
    assert.equal(await checkout.read(), text);
  });

function assertRejected({ status, output }, version) {
  assert.notEqual(status, 0, "npm run check fails");
  assert.match(output, /changelog/i, "the failure names the changelog");
  assert.ok(output.includes(version), "the failure names the version");
}

const checkCases = [
  {
    name: "passes for a bump with one non-empty entry",
    version: bumpedVersion,
    contents: changelog(entry, mainSection, olderSection),
  },
  {
    name: "fails for a bump without an entry",
    version: bumpedVersion,
    contents: mainChangelog,
    rejects: bumpedVersion,
  },
  {
    name: "fails for a bump whose entry is empty",
    version: bumpedVersion,
    contents: changelog(`## ${bumpedVersion}\n`, mainSection, olderSection),
    rejects: bumpedVersion,
  },
  {
    name: "fails when the bumped version has two entries",
    version: bumpedVersion,
    contents: changelog(entry, entry, mainSection, olderSection),
    rejects: bumpedVersion,
  },
  {
    name: "fails when an earlier version has two entries",
    version: mainVersion,
    contents: changelog(mainSection, olderSection, olderSection),
    rejects: "1.2.0",
  },
  {
    name: "fails when a PR without a bump adds an entry for a future version",
    version: mainVersion,
    contents: changelog(entry, mainSection, olderSection),
    rejects: bumpedVersion,
  },
  {
    name: "fails when a PR without a bump backfills an entry main does not have",
    version: mainVersion,
    contents: changelog(mainSection, olderSection, section("1.1.0", "A backfilled release.")),
    rejects: "1.1.0",
  },
  {
    name: "passes without a bump when the changelog is unchanged",
    version: mainVersion,
    contents: mainChangelog,
  },
  {
    name: "passes without a bump when the prose of an existing entry is corrected",
    version: mainVersion,
    contents: changelog(
      section(mainVersion, "The current release fixed claim errors."),
      olderSection,
    ),
  },
];

for (const { name, version, contents, rejects } of checkCases)
  test(`the changelog check ${name}`, async (t) => {
    const checkout = await fixture(t, version);
    await checkout.write(contents);
    const result = checkout.check();
    if (rejects) assertRejected(result, rejects);
    else assert.equal(result.status, 0, result.output);
  });

const readSource = (path) => readFile(join(sourceRoot, path), "utf8");
const markdownSection = (text, heading) =>
  text.split(/^(?=#{2,3} )/m).find((part) => heading.test(part.split("\n", 1)[0])) ?? "";

test("the README links to the changelog", async () => {
  assert.match(await readSource("README.md"), /\]\((?:\.\/)?docs\/changelog\.md[^)]*\)/);
});

test("the installation upgrade guidance links to the changelog", async () => {
  const text = await readSource("docs/installation.md");
  const start = text.search(/^## .*upgrad/im);
  assert.ok(start >= 0, "installation docs have an upgrade section");
  const rest = text.slice(start + 3);
  const end = rest.search(/^## /m);
  assert.match(end < 0 ? rest : rest.slice(0, end), /\]\((?:\.\/)?changelog\.md[^)]*\)/);
});

test("the release procedure documents the changelog entry", async () => {
  const text = await readSource("docs/grait-development.md");
  const procedure = markdownSection(text, /^### Decide and prepare a package release/);
  assert.match(procedure, /changelog/i);
});
