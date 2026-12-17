import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../", import.meta.url);
const scriptName = "test:coverage";
const command = `npm run ${scriptName}`;
const manifestSource = await readFile(new URL("package.json", root), "utf8");

const directFile = "zz-direct-probe.mjs";
const childFile = "zz-child-probe.mjs";
const excludedFiles = ["zz-probe.test.mjs", "zz-helper-probe.mjs", "zz-bundle-probe.mjs"];
const fixtureFiles = {
  [`scripts/lib/${directFile}`]: "export const direct = () => 1;\n",
  [`scripts/lib/${childFile}`]:
    "const answer = () => 2;\nif (answer() !== 2) throw new Error('unexpected');\n",
  "tests/helpers/zz-helper-probe.mjs": "export const helper = () => 3;\n",
  "dist/zz-bundle-probe.mjs": "export const bundled = () => 4;\n",
  "tests/zz-probe.test.mjs": `import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { direct } from "../scripts/lib/${directFile}";
import { helper } from "./helpers/zz-helper-probe.mjs";
import { bundled } from "../dist/zz-bundle-probe.mjs";
test("probe", () => {
  direct(), helper(), bundled();
  execFileSync(process.execPath, ["scripts/lib/${childFile}"]);
});
`,
};

function percentagesFor(output, label) {
  const row = output.split("\n").find((line) => label.test(line));
  return row?.replace(label, "").match(/\d+(?:\.\d+)?/g) ?? [];
}

test("the coverage command reports scripts/ per file and in total, including child processes", async (t) => {
  assert.ok(JSON.parse(manifestSource).scripts[scriptName], `package.json defines ${scriptName}`);
  const directory = await mkdtemp(join(tmpdir(), "grait-coverage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL("scripts", root), join(directory, "scripts"), { recursive: true });
  await writeFile(join(directory, "package.json"), manifestSource);
  for (const [path, source] of Object.entries(fixtureFiles)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), source);
  }
  const env = { ...process.env };
  for (const name of ["NODE_TEST_CONTEXT", "NODE_V8_COVERAGE", "NODE_OPTIONS"]) delete env[name];

  const result = spawnSync("npm", ["run", scriptName], {
    cwd: directory,
    env,
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(result.status, 0, "the command succeeds on a passing suite");
  const output = stripVTControlCharacters(result.stdout + result.stderr);

  for (const metric of [/\bline/i, /\bbranch/i, /\bfunc/i]) assert.match(output, metric);
  assert.ok(percentagesFor(output, /all files|\btotal\b/i).length >= 3, "totals are reported");
  assert.ok(percentagesFor(output, new RegExp(directFile)).length >= 3, "per-file row is reported");
  const child = percentagesFor(output, new RegExp(childFile));
  assert.ok(child.length >= 3, "a file run only in a child process is reported");
  assert.ok(Number(child[0]) > 0, "child-process execution counts as covered");
  for (const file of excludedFiles)
    assert.ok(!output.includes(file), `${file} is outside the measured scope`);
});

test("CI runs the coverage command for pull requests", async () => {
  const workflow = parse(await readFile(new URL(".github/workflows/ci.yml", root), "utf8"));
  assert.ok(workflow.on.pull_request);
  const pushOnly = /event_name\s*==\s*'push'/;
  const steps = Object.values(workflow.jobs)
    .filter((job) => !pushOnly.test(job.if ?? ""))
    .flatMap((job) => job.steps.flatMap((step) => [step, ...(step.parallel ?? [])]))
    .filter((step) => !pushOnly.test(step.if ?? ""));
  assert.ok(
    steps.some(({ run }) => run?.includes(command)),
    `a pull request CI step runs ${command}`,
  );
});

test("development docs explain the coverage command and comparison against the base", async () => {
  const docs = await readFile(new URL("docs/grait-development.md", root), "utf8");
  assert.ok(docs.includes(command), `docs name ${command}`);
  assert.match(docs, /coverage[\s\S]*\bbase\b|\bbase\b[\s\S]*coverage/i);
  assert.match(docs, /\bcompar/i);
});
