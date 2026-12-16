import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliFormModule = new URL("../scripts/lib/cli-form.mjs", import.meta.url);
const exceptionMarker = "<!-- cli-form: exception -->";

/**
 * Loads the CLI form checker, turning a missing module into an assertion failure.
 * @returns {Promise<object>} The checker module exports.
 */
async function loadCliForm() {
  try {
    return await import(cliFormModule);
  } catch (error) {
    assert.fail(`scripts/lib/cli-form.mjs is unavailable: ${error.code || error.message}`);
  }
}

/**
 * Builds a document from lines so line numbers in assertions stay explicit.
 * @param {string} path - Repository-relative path.
 * @param {string[]} lines - Document lines.
 * @returns {{path: string, text: string}} Document input.
 */
const documentOf = (path, lines) => ({ path, text: `${lines.join("\n")}\n` });

const locations = (findings) => findings.map(({ path, line, form }) => ({ path, line, form }));

test("a file using only the npm run form passes", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("automation/skills/example/SKILL.md", [
      "# Example",
      "Run `npm run orchestrator -- status`.",
      "Then `npm run github -- push --issue N`.",
    ]),
  ]);
  assert.deepEqual(findings, []);
});

test("a file using only the grait form passes", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/example.md", [
      "```sh",
      "grait orchestrator start",
      "grait github checks --pr 456",
      "```",
    ]),
  ]);
  assert.deepEqual(findings, []);
});

test("different files may each use their own single form", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/adopter.md", ["Run `grait orchestrator status`."]),
    documentOf("docs/source.md", ["Run `npm run orchestrator -- status`."]),
  ]);
  assert.deepEqual(findings, []);
});

test("an unexplained mix fails naming the file and line", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/mixed.md", [
      "# Mixed",
      "",
      "Run `grait orchestrator status`.",
      "",
      "Then `grait github checks --pr N`.",
      "",
      "Afterwards `npm run github -- push --issue N`.",
      "",
      "And `npm run orchestrator -- sync --pr N`.",
    ]),
  ]);
  assert.deepEqual(locations(findings), [
    { path: "docs/mixed.md", line: 7, form: "npm" },
    { path: "docs/mixed.md", line: 9, form: "npm" },
  ]);
  assert.ok(findings[0].message.includes("docs/mixed.md:7"));
  assert.ok(findings[1].message.includes("docs/mixed.md:9"));
});

test("the first unmarked occurrence sets the file form", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("automation/skills/example/SKILL.md", [
      "1. Inspect `npm run orchestrator -- status`.",
      "2. Use `grait github checks --pr N`.",
      "3. Publish with `npm run github -- push --issue N`.",
    ]),
  ]);
  assert.deepEqual(locations(findings), [
    { path: "automation/skills/example/SKILL.md", line: 2, form: "grait" },
  ]);
  assert.ok(findings[0].message.includes("automation/skills/example/SKILL.md:2"));
});

test("a marked exception on the same line passes", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/marked.md", [
      "Run `grait orchestrator status`.",
      `In a GRAIT checkout without a global CLI use \`npm run orchestrator -- status\`. ${exceptionMarker}`,
    ]),
  ]);
  assert.deepEqual(findings, []);
});

test("a marked exception on the preceding line passes", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/marked.md", [
      "Run `npm run orchestrator -- status`.",
      exceptionMarker,
      "An adopting repository runs `grait orchestrator status`.",
      "```sh",
      "# cli-form: exception",
      "grait github checks --pr 456",
      "```",
    ]),
  ]);
  assert.deepEqual(findings, []);
});

test("a marker two lines above does not explain an occurrence", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/distant.md", [
      "Run `npm run orchestrator -- status`.",
      exceptionMarker,
      "",
      "An adopting repository runs `grait orchestrator status`.",
    ]),
  ]);
  assert.deepEqual(locations(findings), [{ path: "docs/distant.md", line: 4, form: "grait" }]);
});

test("repository slugs, skill names, and the up-to-date main script form are not CLI forms", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/names.md", [
      "Run `npm run orchestrator -- status`.",
      "The rodush/grait github App and the @rodush/grait github package are names.",
      "Load the grait-orchestrator and grait-review skills.",
      "cd ../issue-123 && node ../grait/scripts/orchestrator.mjs status",
      "cd ../issue-123 && node ../grait/scripts/github.mjs push --issue 123",
    ]),
  ]);
  assert.deepEqual(findings, []);
});

/**
 * Writes repository-relative files beneath a temporary root.
 * @param {string} root - Temporary repository root.
 * @param {Record<string, string[]>} files - Lines by repository-relative path.
 * @returns {Promise<void>} Resolves once every file is written.
 */
async function writeFiles(root, files) {
  for (const [path, lines] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `${lines.join("\n")}\n`);
  }
}

test("the repository check scans shared docs and automation content only", async (t) => {
  const { checkRepositoryCliForms } = await loadCliForm();
  const root = await mkdtemp(join(tmpdir(), "grait-cli-form-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mixed = ["Run `grait orchestrator status`.", "Then `npm run github -- push --issue N`."];
  await writeFiles(root, {
    "docs/project/mixed.md": mixed,
    "automation/skills/example/SKILL.md": mixed,
    "automation/policy/clean.md": ["Run `npm run orchestrator -- status`."],
    "scripts/notes.md": mixed,
    "tests/fixture.md": mixed,
  });
  const findings = await checkRepositoryCliForms(root);
  assert.deepEqual(locations(findings), [
    { path: "automation/skills/example/SKILL.md", line: 2, form: "npm" },
    { path: "docs/project/mixed.md", line: 2, form: "npm" },
  ]);
});

test("the repository's shared content has no unexplained CLI form mix", async () => {
  const { checkRepositoryCliForms } = await loadCliForm();
  const findings = await checkRepositoryCliForms(repositoryRoot);
  assert.deepEqual(
    findings.map(({ message }) => message),
    [],
  );
});

test("shared automation documents the up-to-date main command form for issue worktrees", async () => {
  const markdown = [];
  const collect = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await collect(path);
      else if (entry.name.endsWith(".md")) markdown.push(await readFile(path, "utf8"));
    }
  };
  await collect(join(repositoryRoot, "automation"));
  const text = markdown.join("\n");
  for (const cli of ["orchestrator", "github"])
    assert.match(
      text,
      new RegExp(`cd [^\\s&]+ && node [^\\s]+/scripts/${cli}\\.mjs`),
      `automation must document running scripts/${cli}.mjs from up-to-date main against an issue worktree`,
    );
});

test("npm run check fails on an unexplained mix and names the file and line", async (t) => {
  const copy = await mkdtemp(join(tmpdir(), "grait-cli-form-check-"));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(repositoryRoot, copy, {
    recursive: true,
    filter: (source) => {
      const top = relative(repositoryRoot, source).split(/[\\/]/)[0];
      return top !== "node_modules" && top !== ".git";
    },
  });
  await symlink(join(repositoryRoot, "node_modules"), join(copy, "node_modules"), "dir");
  await writeFiles(copy, {
    "docs/cli-form-fixture.md": [
      "# Fixture",
      "",
      "Run `grait orchestrator status`.",
      "",
      "Then `npm run orchestrator -- sync --pr 456`.",
    ],
  });
  const result = spawnSync(process.execPath, ["scripts/check.mjs"], {
    cwd: copy,
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_PATH: "", GITHUB_EVENT_NAME: "" },
  });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes("docs/cli-form-fixture.md:5"));
});
