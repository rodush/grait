import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  repositoryRoot,
  loadCliForm,
  documentOf,
  locations,
  writeFiles,
  sharedLocations,
  readEntryPointGuidance,
  runCheckWithDocuments,
  generateRoleDefinitions,
} from "./helpers/cli-form.mjs";

const exceptionMarker = "<!-- cli-form: exception -->";
const npmCommand = /npm run (?:orchestrator|github)\b/;
const credentialedNpmCommand =
  /npm run (?:github -- (?:push|pr)|orchestrator -- (?:claim|ready|ready-pr|review|resume-review|sync|verify|handoff|next|worker|worktree|start))(?![\w-])/;

test("every unmarked npm run command fails even when the file uses no other form", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const path = "automation/skills/example/SKILL.md";
  const findings = findCliFormMixes([
    documentOf(path, [
      "# Example",
      "Run `npm run orchestrator -- status`.",
      "",
      "Then `npm run github -- push --issue N`.",
    ]),
  ]);
  assert.deepEqual(locations(findings), [
    { path, line: 2, form: "npm" },
    { path, line: 4, form: "npm" },
  ]);
  assert.ok(findings[0].message.includes(`${path}:2`));
  assert.ok(findings[1].message.includes(`${path}:4`));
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

test("grait is never the offending form, even after an unmarked npm run command", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const path = "automation/skills/example/SKILL.md";
  const findings = findCliFormMixes([
    documentOf(path, [
      "1. Inspect `npm run orchestrator -- status`.",
      "2. Use `grait github checks --pr N`.",
      "3. Then `grait orchestrator status`.",
    ]),
  ]);
  assert.deepEqual(locations(findings), [{ path, line: 1, form: "npm" }]);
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
      "Run `grait orchestrator status`.",
      exceptionMarker,
      "Try branch code without credentials: `npm run orchestrator -- --help`.",
      "```sh",
      "# cli-form: exception",
      "npm run github -- --help",
      "```",
    ]),
  ]);
  assert.deepEqual(findings, []);
});

test("a marker two lines above does not excuse an npm run command", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/distant.md", [
      "# Distant",
      exceptionMarker,
      "",
      "Try `npm run orchestrator -- --help`.",
    ]),
  ]);
  assert.deepEqual(locations(findings), [{ path: "docs/distant.md", line: 4, form: "npm" }]);
});

test("repository slugs, package names, and skill names are not CLI commands", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const findings = findCliFormMixes([
    documentOf("docs/names.md", [
      "The rodush/grait github App and the @rodush/grait github package are names.",
      "Load the grait-orchestrator and grait-review skills.",
      "Other scripts such as `npm run check` and `npm run validate:local` are unaffected.",
    ]),
  ]);
  assert.deepEqual(findings, []);
});

test("the repository check scans docs, automation, AGENTS.md, and CONTRIBUTING.md", async (t) => {
  const { checkRepositoryCliForms } = await loadCliForm();
  const root = await mkdtemp(join(tmpdir(), "grait-cli-form-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unmarked = ["# Fixture", "Run `npm run github -- push --issue N`."];
  await writeFiles(root, {
    "AGENTS.md": unmarked,
    "CONTRIBUTING.md": unmarked,
    "docs/project/unmarked.md": unmarked,
    "automation/skills/example/SKILL.md": unmarked,
    "automation/policy/clean.md": ["Run `grait orchestrator status`."],
    "scripts/notes.md": unmarked,
    "tests/fixture.md": unmarked,
  });
  const findings = await checkRepositoryCliForms(root);
  assert.deepEqual(locations(findings), [
    { path: "AGENTS.md", line: 2, form: "npm" },
    { path: "CONTRIBUTING.md", line: 2, form: "npm" },
    { path: "automation/skills/example/SKILL.md", line: 2, form: "npm" },
    { path: "docs/project/unmarked.md", line: 2, form: "npm" },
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

test("shared content has no unmarked npm run orchestrator or github command", async () => {
  const marker = "cli-form: exception";
  assert.deepEqual(
    await sharedLocations(
      (line, previous) =>
        npmCommand.test(line) && !line.includes(marker) && !previous.includes(marker),
    ),
    [],
  );
});

test("shared content never gives credentialed workflow commands in the npm run form", async () => {
  assert.deepEqual(await sharedLocations((line) => credentialedNpmCommand.test(line)), []);
});

test("shared content does not instruct running scripts from a separate main checkout", async () => {
  assert.deepEqual(
    await sharedLocations(
      (line) =>
        /\bnode\s+\S+\/scripts\/(?:orchestrator|github)\.mjs/.test(line) ||
        line.includes("<up-to-date-main>") ||
        (npmCommand.test(line) && /up-to-date/.test(line)),
    ),
    [],
  );
});

test("orchestrator skill gives credentialed issue worktree steps in the grait form", async () => {
  const skill = await readFile(
    join(repositoryRoot, "automation/skills/grait-orchestrator/SKILL.md"),
    "utf8",
  );
  for (const command of [
    "grait orchestrator claim --issue",
    "grait orchestrator verify --issue",
    "grait github push --issue",
    "grait github pr --issue",
    "grait orchestrator review --pr",
  ])
    assert.ok(skill.includes(command), `orchestrator skill must give \`${command}\``);
});

test("entry point guidance explains how to install a current grait on a fresh clone", async () => {
  const guidance = await readEntryPointGuidance();
  assert.match(guidance, /fresh/i);
  assert.match(guidance, /npm install --global --ignore-scripts @rodush\/grait/);
});

test("entry point guidance explains how to update a grait refused as stale", async () => {
  const guidance = await readEntryPointGuidance();
  assert.match(guidance, /\b(?:stale|outdated)\b/i);
  assert.match(guidance, /\b(?:update|upgrade|reinstall)\b/i);
});

test("entry point guidance limits npm run to trying out branch code without credentials", async () => {
  const guidance = await readEntryPointGuidance();
  assert.match(guidance, /without credentials/i);
  assert.match(guidance, /branch/i);
  assert.match(guidance, npmCommand);
  assert.match(guidance, /cli-form: exception/);
});

test("generated role definitions have no unmarked npm run orchestrator or github command", async () => {
  const { findCliFormMixes } = await loadCliForm();
  const definitions = await generateRoleDefinitions();
  assert.deepEqual(
    findCliFormMixes(definitions.map(([path, text]) => ({ path, text }))).map(
      ({ path, line }) => `${path}:${line}`,
    ),
    [],
  );
});

test("generated role definitions direct roles to the installed grait CLI", async () => {
  const definitions = await generateRoleDefinitions();
  assert.deepEqual(
    definitions
      .filter(([, text]) => !/installed `?grait`? CLI|\bgrait (?:orchestrator|github)\b/.test(text))
      .map(([path]) => path),
    [],
  );
});

test("the repository check scans generated role definitions of every harness", async (t) => {
  const { checkRepositoryCliForms } = await loadCliForm();
  const root = await mkdtemp(join(tmpdir(), "grait-cli-form-roles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFiles(root, {
    ".claude/agents/grait-example.md": ["# Example", "Use npm run github for GitHub publishing."],
    ".codex/agents/grait-example.toml": [
      'name = "grait-example"',
      'description = "Example"',
      'developer_instructions = "Use npm run orchestrator for queue policy."',
    ],
    ".github/agents/grait-example.agent.md": [
      "# Example",
      "",
      "",
      "Use npm run orchestrator for queue policy.",
    ],
    ".claude/agents/grait-clean.md": ["Use `grait orchestrator status`."],
  });
  const findings = await checkRepositoryCliForms(root);
  assert.deepEqual(locations(findings), [
    { path: ".claude/agents/grait-example.md", line: 2, form: "npm" },
    { path: ".codex/agents/grait-example.toml", line: 3, form: "npm" },
    { path: ".github/agents/grait-example.agent.md", line: 4, form: "npm" },
  ]);
  for (const { path, line, message } of findings) assert.ok(message.includes(`${path}:${line}`));
});

test("npm run check fails on an unexplained mix, a lone npm run command and a Codex role definition, naming each file and line", async (t) => {
  const codexPath = ".codex/agents/grait-cli-form-fixture.toml";
  const mixedPath = "docs/cli-form-fixture.md";
  const lonePath = "docs/cli-form-lone-fixture.md";
  const result = await runCheckWithDocuments(t, {
    [mixedPath]: [
      "# Fixture",
      "",
      "Run `grait orchestrator status`.",
      "",
      "Then `npm run orchestrator -- sync --pr 456`.",
    ],
    [lonePath]: ["# Fixture", "", "Run `npm run orchestrator -- sync --pr 456`."],
    [codexPath]: [
      'name = "grait-cli-form-fixture"',
      'description = "Fixture"',
      'developer_instructions = "Publish with npm run github -- push --issue 456."',
    ],
  });
  assert.notEqual(result.status, 0);
  for (const location of [`${mixedPath}:5`, `${lonePath}:3`, `${codexPath}:3`])
    assert.ok(result.stderr.includes(location), `names ${location}`);
});
