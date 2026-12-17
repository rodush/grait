import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import {
  findHelperDefinitions,
  listTestFiles,
  readText,
  validationSection,
} from "./helpers/test-structure.mjs";

const guidelinesUrl = new URL("../docs/coding-guidelines.md", import.meta.url);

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

test("test files contain only test cases and import their helper functions from tests/helpers", async () => {
  const offenders = [];
  for (const path of await listTestFiles())
    for (const { name, line } of findHelperDefinitions(await readText(path)))
      offenders.push(`${basename(path)}:${line} ${name}`);
  assert.deepEqual(offenders, [], "helper definitions found in test files");
});

test("the coding guidelines Validation section requires test files to hold only test cases and helpers to live in tests/helpers", async () => {
  const section = validationSection(await readText(guidelinesUrl));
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
      message: `docs/coding-guidelines.md Validation section lacks: ${problems.join("; ")}`,
      operator: "match",
    });
    error.publicObservation = {
      operator: "match",
      expected:
        "Validation bullet stating test files contain only test cases, and that helper functions (fixtures, setup and teardown, builders, custom assertions) live in tests/helpers/ and are imported",
      observed: `missing: ${problems.join("; ")}`,
    };
    throw error;
  }
});
