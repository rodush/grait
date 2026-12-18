import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import {
  findDuplicateHelpers,
  findHelperDefinitions,
  listHelperFiles,
  listTestFiles,
  extractMarkdownSectionBody,
  readText,
} from "./helpers/test-structure.mjs";

const codingGuidelinesUrl = new URL("../docs/coding-guidelines.md", import.meta.url);
const developmentGuideUrl = new URL("../docs/grait-development.md", import.meta.url);

test("the helper detector finds module-level helpers and ignores runner callbacks", () => {
  const source = [
    'import test from "node:test";',
    "function plain() {}",
    "export async function exported() {}",
    "const arrow = (value) => value;",
    "const asyncArrow = async (value) => value;",
    "const expression = function () {};",
    "class Builder {}",
    "const data = [1, 2, 3];",
    'test("case", async () => {',
    "  const inner = () => 1;",
    "  function nested() {}",
    "});",
    "for (const name of data) test(`case ${name}`, () => {});",
  ].join("\n");
  assert.deepEqual(
    findHelperDefinitions(source).map(({ name }) => name),
    ["plain", "exported", "arrow", "asyncArrow", "expression", "Builder"],
  );
});

test("the duplicate detector reports helpers copied into more than one module, even when renamed", () => {
  const modules = [
    {
      path: "a.mjs",
      source: "export function copied(a) { return a + 1; }\nexport const onlyA = () => 1;",
    },
    { path: "b.mjs", source: "function renamed(a) {\n  return a + 1;\n}\nconst onlyB = () => 2;" },
  ];
  assert.deepEqual(findDuplicateHelpers(modules), [
    { names: ["copied", "renamed"], paths: ["a.mjs", "b.mjs"] },
  ]);
});

test("no helper function body is copied into more than one module under tests/helpers", async () => {
  const modules = await Promise.all(
    (await listHelperFiles()).map(async (path) => ({
      path: basename(path),
      source: await readText(path),
    })),
  );
  assert.deepEqual(findDuplicateHelpers(modules), [], "duplicate helper definitions");
});

test("test files contain only test cases and import their helper functions from tests/helpers", async () => {
  const offenders = [];
  for (const path of await listTestFiles())
    for (const { name, line } of findHelperDefinitions(await readText(path)))
      offenders.push(`${basename(path)}:${line} ${name}`);
  assert.deepEqual(offenders, [], "helper definitions found in test files");
});

test("the GRAIT development guide Coding guidelines section requires test files to hold only test cases and helpers to live in tests/helpers", async () => {
  const section = extractMarkdownSectionBody(
    await readText(developmentGuideUrl),
    "Coding guidelines",
  );
  const problems = [
    /\btest files?\b[^.\n]*\bonly test cases\b/i.test(section)
      ? ""
      : "test files containing only test cases",
    /\bhelper functions?\b[^.\n]*`?tests\/helpers\/?`?/i.test(section)
      ? ""
      : "helper functions living in tests/helpers/",
  ].filter(Boolean);
  if (problems.length) {
    const error = new assert.AssertionError({
      message: `docs/grait-development.md Coding guidelines section lacks: ${problems.join("; ")}`,
      operator: "match",
    });
    error.publicObservation = {
      operator: "match",
      expected:
        "A bullet in the Coding guidelines section of docs/grait-development.md stating test files contain only test cases, and that helper functions (fixtures, setup and teardown, builders, custom assertions) live in tests/helpers/ and are imported",
      observed: `missing: ${problems.join("; ")}`,
    };
    throw error;
  }
});

test("the shared coding guidelines Design and scope section states the boy-scout rule", async () => {
  const section = extractMarkdownSectionBody(
    await readText(codingGuidelinesUrl),
    "Design and scope",
  );
  if (!/\bboy[- ]scout rule\b/i.test(section)) {
    const error = new assert.AssertionError({
      message: "docs/coding-guidelines.md Design and scope section lacks the boy-scout rule",
      operator: "match",
    });
    error.publicObservation = {
      operator: "match",
      expected:
        "A bullet in the Design and scope section of docs/coding-guidelines.md that states the boy-scout rule: leave the code in better shape than found, and in legacy code follow the current rules instead of the old style",
      observed: "missing: a bullet naming the boy-scout rule",
    };
    throw error;
  }
});
