import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const npmMock = fileURLToPath(new URL("./helpers/validation-npm.mjs", import.meta.url));
const checks = ["check", "bundle:check", "format:check", "lint:md"];

async function validationFixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "grait-local-validation-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  const trace = join(directory, "npm.jsonl");
  await mkdir(bin);
  await writeFile(trace, "");
  await writeFile(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${npmMock}" "$@"\n`, {
    mode: 0o700,
  });
  const env = {
    PATH: [bin, process.env.PATH].join(delimiter),
    HOME: directory,
    TMPDIR: directory,
    GRAIT_VALIDATION_TRACE: trace,
  };
  return {
    directory,
    env,
    options: { cwd: sourceRoot, env, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 },
    async events() {
      return (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    },
  };
}

function isOutsideWorktree(path) {
  const relativePath = relative(sourceRoot, resolve(path));
  return relativePath.startsWith("../") || isAbsolute(relativePath);
}

async function diagnosticText(path) {
  const metadata = await stat(path).catch(() => undefined);
  if (metadata?.isFile()) return readFile(path, "utf8");
  if (metadata?.isDirectory()) {
    const entries = await readdir(path, { withFileTypes: true });
    return (
      await Promise.all(
        entries
          .filter((entry) => entry.isFile())
          .map((entry) => readFile(join(path, entry.name), "utf8")),
      )
    ).join("\n");
  }
  return "";
}

async function advertisedDiagnostics(output) {
  const paths = [...new Set(output.match(/\/[^\s`"'<>()[\],;]+/g) || [])].filter(isOutsideWorktree);
  return (await Promise.all(paths.map(diagnosticText))).join("\n");
}

test("local validation reports concurrent mixed results and keeps full diagnostics", async (t) => {
  const fixture = await validationFixture(t);
  fixture.env.GRAIT_VALIDATION_SCENARIO = "mixed";
  // Resolve the outer npm using the real PATH. Its validate:local script sees the test npm.
  const npm = execFileSync("which", ["npm"], { encoding: "utf8" }).trim();
  const result = spawnSync(npm, ["run", "validate:local"], fixture.options);
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, "required check failures propagate");
  const events = await fixture.events();
  const finished = events
    .filter(({ event }) => event === "finish")
    .map(({ name }) => name)
    .sort();
  assert.deepEqual(finished, [...checks].sort(), "all independent scripts complete");
  assert.ok(
    events.slice(0, checks.length).every(({ event }) => event === "start"),
    "independent checks start before any completes",
  );
  assert.ok(!events.some(({ event }) => event === "pack"), "packaging is opt-in");

  const output = result.stdout + result.stderr;
  assert.ok(output.length < 5000, "terminal output remains bounded");
  for (const [check, status] of [
    ["check", /pass|succe|\bok\b/i],
    ["bundle:check", /fail|error/i],
    ["format:check", /environment|permission|eacces/i],
    ["lint:md", /pass|succe|\bok\b/i],
  ]) {
    assert.ok(
      output.split("\n").some((line) => line.includes(check) && status.test(line)),
      `reports the result for ${check}`,
    );
  }
  assert.match(output, /npm run bundle|generated bundles differ/i);
  assert.match(output, /EACCES|permission denied/i);
  const diagnostics = await advertisedDiagnostics(output);
  for (const check of checks) {
    assert.ok(diagnostics.includes(`FULL STDOUT ${check}`), `retains stdout for ${check}`);
    assert.ok(diagnostics.includes(`FULL STDERR ${check}`), `retains stderr for ${check}`);
    assert.ok(
      diagnostics.includes(`END STDOUT ${check}`),
      `retains the end of stdout for ${check}`,
    );
    assert.ok(
      diagnostics.includes(`END STDERR ${check}`),
      `retains the end of stderr for ${check}`,
    );
  }
});

test("opt-in dry-run packaging works with an unusable caller npm cache and log path", async (t) => {
  const fixture = await validationFixture(t);
  const unusable = join(fixture.directory, "not-a-directory");
  await writeFile(unusable, "");
  fixture.env.npm_config_cache = join(unusable, "cache");
  fixture.env.npm_config_logs_dir = join(unusable, "logs");
  const result = spawnSync(
    process.execPath,
    [join(sourceRoot, "scripts/validate-local.mjs"), "--pack"],
    fixture.options,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = await fixture.events();
  const packaging = events.filter(({ event }) => event === "pack");
  assert.equal(packaging.length, 1, "executes the requested packaging check");
  assert.ok(isOutsideWorktree(packaging[0].name), "npm uses a log directory outside the worktree");
  assert.deepEqual(
    events
      .filter(({ event }) => event === "finish")
      .map(({ name }) => name)
      .sort(),
    [...checks].sort(),
  );
});

test("local validation reports the check cause after an incidental npm warning", async (t) => {
  const fixture = await validationFixture(t);
  fixture.env.GRAIT_VALIDATION_SCENARIO = "warning-before-check-failure";
  const result = spawnSync(
    process.execPath,
    [join(sourceRoot, "scripts/validate-local.mjs")],
    fixture.options,
  );
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  const output = result.stdout + result.stderr;
  assert.ok(output.length < 5000, "keeps terminal output bounded");
  const diagnostics = await advertisedDiagnostics(output);
  assert.match(diagnostics, /npm warn Unknown env config/);
  assert.match(diagnostics, /Complete link audit trace begins/);
  assert.match(diagnostics, /Broken local link: docs\/missing-guide\.md/);
  assert.match(output, /Broken local link: docs\/missing-guide\.md/);
});
