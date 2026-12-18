import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  source,
  npmRegistry,
  githubRegistry,
  packageName,
  revision,
  sourceManifest,
  runCommandWithEnvironment,
  readRecordedCalls,
  publishingJobs,
  releaseCheckout,
  runRelease,
  publicInstall,
} from "./helpers/npm-publication.mjs";
import { runGitCommandWithEnvironment } from "./helpers/git.mjs";

await ensureBuiltCLI();

const otherRevision = "c9".repeat(20);
test("the public npm release uses OIDC and is gated by canonical main validation", async () => {
  const { workflow, github, publicNpm } = await publishingJobs();
  assert.ok(publicNpm, "The validated release workflow must grant an npm publishing job OIDC");
  const [, job] = publicNpm;
  assert.ok(github, "The GitHub Packages release should remain available");
  assert.notEqual(publicNpm[0], github[0]);
  assert.equal(workflow.permissions?.["id-token"], undefined);
  assert.match(job.if, /github\.repository\s*==\s*'rodush\/grait'/);
  assert.match(job.if, /github\.event_name\s*==\s*'push'/);
  assert.match(job.if, /github\.ref\s*==\s*'refs\/heads\/main'/);
  assert.doesNotMatch(job.if, /\|\||\balways\s*\(/);
  const dependencies = [job.needs].flat();
  assert.ok(dependencies.includes("validate"));
  assert.ok(!dependencies.includes(github[0]), "GitHub Packages cannot gate a public npm retry");
  assert.ok(
    ![github[1].needs].flat().includes(publicNpm[0]),
    "Public npm cannot gate a GitHub Packages retry",
  );
  for (const environment of [job.env, ...job.steps.map((step) => step.env)]) {
    for (const [name, value] of Object.entries(environment ?? {})) {
      if (/token|secret/i.test(name)) assert.doesNotMatch(String(value), /secrets\.|github\.token/);
    }
  }
});

test("the existing GitHub Packages release preserves its prebuilt package contract", async (t) => {
  const { github } = await publishingJobs();
  assert.ok(github);
  const f = await releaseCheckout(t);
  const result = runRelease(f, github[1]);
  assert.equal(result.status, 0, result.stderr);
  const upload = (await readRecordedCalls(f.env)).find(({ operation }) => operation === "publish");
  assert.ok(upload);
  assert.equal(upload.publishRegistry, githubRegistry);
  assert.equal(upload.manifest.graitSourceRevision, f.sha);
  assert.equal(upload.executable, f.executable);
  assert.equal(upload.digest, f.digest);
});

test("release retries independently publish each missing registry version from the same tested archive", async (t) => {
  const { github, publicNpm } = await publishingJobs();
  assert.ok(github && publicNpm, "Each registry must have a release path");
  const f = await releaseCheckout(t);
  for (const [present, missing] of [
    [githubRegistry, npmRegistry],
    [npmRegistry, githubRegistry],
  ]) {
    await rm(f.env.FIXTURE_LOG, { force: true });
    for (const [, job] of [github, publicNpm]) {
      const result = runRelease(f, job, { FIXTURE_PRESENT: present });
      assert.equal(result.status, 0, result.stderr);
    }
    const activity = await readRecordedCalls(f.env);
    const queries = activity.filter(({ operation }) => operation === "view");
    assert.deepEqual(
      new Set(queries.map(({ requestedRegistry }) => requestedRegistry)),
      new Set([githubRegistry, npmRegistry]),
    );
    const uploads = activity.filter(({ operation }) => operation === "publish");
    assert.deepEqual(
      uploads.map(({ publishRegistry }) => publishRegistry),
      [missing],
    );
    const [upload] = uploads;
    assert.equal(upload.manifest.name, packageName);
    assert.equal(upload.manifest.version, f.version);
    assert.equal(upload.manifest.graitSourceRevision, f.sha);
    assert.equal(upload.executable, f.executable);
    assert.deepEqual(upload.files, ["LICENSE", "README.md", "dist/cli.mjs", "package.json"]);
    assert.equal(upload.digest, f.digest);
    if (missing === npmRegistry) {
      assert.equal(upload.access, "public");
      assert.ok(upload.args.includes("--provenance"));
    }
  }
});

test("the public npm publisher rejects an unvalidated SHA and skips an unchanged version", async (t) => {
  const { publicNpm } = await publishingJobs();
  assert.ok(publicNpm, "The public npm release path must exist");
  const [, job] = publicNpm;
  const f = await releaseCheckout(t);
  const wrongHead = runRelease(f, job, { GITHUB_SHA: otherRevision });
  assert.notEqual(wrongHead.status, 0, "A good version must not mask a mismatched checkout SHA");
  assert.deepEqual(await readRecordedCalls(f.env), []);
  f.commit("No version change", "--allow-empty");
  const unchanged = runRelease(f, job, {
    GITHUB_SHA: runGitCommandWithEnvironment(f.checkout, f.env, "rev-parse", "HEAD"),
  });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(await readRecordedCalls(f.env), []);
});

test("a credential-free public npm installation verifies the source SHA and previews init", async (t) => {
  const f = await publicInstall(t);
  const version = runCommandWithEnvironment(f.checkout, f.env, process.execPath, [
    f.executable,
    "--version",
  ]);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), sourceManifest.version);
  const preview = f.preview();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, new RegExp(revision));
  assert.match(preview.stdout, /\.github\/workflows\/grait\.yml/);
  const registryCalls = await readRecordedCalls(f.env);
  assert.ok(
    registryCalls.some(
      ({ args, requestedRegistry }) =>
        requestedRegistry === npmRegistry && args.includes(f.env.FIXTURE_SPEC),
    ),
  );
  assert.equal(runGitCommandWithEnvironment(f.checkout, f.env, "status", "--porcelain"), "");
});

test("public npm init rejects source revision, exact version, and executable mismatches", async (t) => {
  const f = await publicInstall(t);
  await writeFile(
    join(f.archive, "package.json"),
    JSON.stringify({ ...f.manifest, graitSourceRevision: otherRevision }),
  );
  const wrongRevision = f.preview();
  assert.notEqual(wrongRevision.status, 0);
  assert.match(wrongRevision.stderr, /provenance|source commit/i);
  assert.ok(
    (await readRecordedCalls(f.env)).some(
      ({ requestedRegistry }) => requestedRegistry === npmRegistry,
    ),
  );
  await writeFile(
    join(f.archive, "package.json"),
    JSON.stringify({ ...f.manifest, version: "99.0.0" }),
  );
  const wrongVersion = f.preview();
  assert.notEqual(wrongVersion.status, 0);
  await writeFile(join(f.archive, "package.json"), JSON.stringify(f.manifest));
  const original = await readFile(f.executable, "utf8");
  await writeFile(f.executable, original + "\n/* modified executable */\n");
  const wrongExecutable = f.preview();
  assert.notEqual(wrongExecutable.status, 0);
  assert.match(wrongExecutable.stderr, /provenance|source commit/i);
  assert.equal(runGitCommandWithEnvironment(f.checkout, f.env, "status", "--porcelain"), "");
});

test("a CI-built public npm release previews its source SHA without a committed executable", async (t) => {
  const f = await publicInstall(t, { ciBuild: true });
  const preview = f.preview();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, new RegExp(revision));
  assert.equal(runGitCommandWithEnvironment(f.checkout, f.env, "status", "--porcelain"), "");

  const { graitDistribution, ...legacy } = JSON.parse(f.env.FIXTURE_SOURCE_MANIFEST);
  f.env.FIXTURE_SOURCE_MANIFEST = JSON.stringify(legacy);
  assert.notEqual(
    f.preview().status,
    0,
    "The canonical source must corroborate the new distribution",
  );
});
