import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { installedProvenance } from "../src/installation-revision.mjs";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  source,
  registry,
  npmName,
  release,
  revision,
  cli,
  graitPackageRepository,
  packageManifest,
  runPublish,
  createInstalledPackage,
  createMockRegistry,
  createMockSource,
} from "./helpers/github-packages.mjs";
import { createScratchDirectory } from "./helpers/files.mjs";
import { runGitCommand } from "./helpers/git.mjs";

await ensureBuiltCLI();

const equivalentRevision = "3b".repeat(20);
test("package metadata targets GitHub Packages and packs only the runnable distribution", async (t) => {
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  assert.equal(manifest.name, npmName);
  assert.equal(manifest.repository.url, `git+${graitPackageRepository.url}`);
  assert.notEqual(manifest.private, true);
  assert.match(manifest.bin?.grait ?? "", /^(?:\.\/)?dist\/cli\.mjs$/);
  const cache = await createScratchDirectory(t);
  const packed = spawnSync(
    "npm",
    ["pack", "--dry-run", "--ignore-scripts", "--json", "--cache", cache],
    { cwd: source, encoding: "utf8", timeout: 15_000 },
  );
  assert.ifError(packed.error);
  assert.equal(packed.status, 0, packed.stderr);
  const packages = JSON.parse(packed.stdout);
  const listing = Array.isArray(packages) ? packages[0] : packages[manifest.name];
  assert.ok(Array.isArray(listing?.files), "npm must report the package file listing");
  const files = listing.files.map(({ path }) => path);
  for (const required of ["package.json", "dist/cli.mjs", "README.md", "LICENSE"])
    assert.ok(files.includes(required), `Missing ${required} from the packed package`);
  assert.ok(
    files.every(
      (name) => name.startsWith("dist/") || ["package.json", "README.md", "LICENSE"].includes(name),
    ),
  );
});

test("only a validated canonical main push can publish with the workflow token", async () => {
  const workflow = parse(await readFile(join(source, ".github/workflows/ci.yml"), "utf8"));
  const jobs = Object.entries(workflow.jobs);
  const writers = jobs.filter(([, job]) => job.permissions?.packages === "write");
  assert.equal(writers.length, 1);
  const [, publish] = writers[0];
  assert.ok(Object.hasOwn(workflow.on, "push"));
  assert.equal(workflow.permissions.contents, "read");
  assert.equal(workflow.permissions.packages, undefined);
  assert.equal(publish.permissions.contents, "read");
  assert.match(publish.if, /github\.repository\s*==\s*'rodush\/grait'/);
  assert.match(publish.if, /github\.event_name\s*==\s*'push'/);
  assert.match(publish.if, /github\.ref\s*==\s*'refs\/heads\/main'/);
  assert.doesNotMatch(publish.if, /\|\||\balways\s*\(/);
  const dependencies = [publish.needs].flat();
  assert.ok(dependencies.includes("validate"));
  const checkoutStep = publish.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.ok(checkoutStep);
  if (checkoutStep.with?.ref) assert.match(checkoutStep.with.ref, /github\.sha/);
  const publishStep = publish.steps.find((step) =>
    step.run?.includes("scripts/publish-package.mjs"),
  );
  assert.ok(publishStep);
  const token = publishStep.env?.NODE_AUTH_TOKEN ?? publish.env?.NODE_AUTH_TOKEN;
  assert.match(token, /(?:secrets\.GITHUB_TOKEN|github\.token)/);
});

test("an unpublished manifest version ships the prebuilt CLI with the full source commit", async (t) => {
  const result = await runPublish(t, "missing");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.commands.map(({ command }) => command),
    ["view", "publish"],
  );
  const [, operation] = result.commands;
  assert.equal(operation.manifest.name, npmName);
  assert.equal(operation.manifest.version, release);
  assert.equal(operation.manifest.graitSourceRevision, result.sha);
  assert.equal(operation.cli, cli);
  assert.equal(operation.digest, result.digest, "Publish the exact CI archive");
  assert.ok(operation.readme && operation.license);
});

test("an older unpublished version can publish after a newer version is already present", async (t) => {
  const result = await runPublish(t, "newer-exists");
  assert.equal(result.status, 0, "Publishing an exact version should work out of order");
  assert.deepEqual(
    result.commands.map(({ command }) => command),
    ["view", "publish"],
  );
  assert.equal(result.commands[1].tag, `release-${release}`);
});

test("a registry version already published skips without a second publish", async (t) => {
  const result = await runPublish(t, "existing");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.commands.map(({ command }) => command),
    ["view"],
  );
});

test("lookup authentication and service failures never attempt to publish", async (t) => {
  for (const status of ["auth", "network"]) {
    const result = await runPublish(t, status);
    assert.ok(result.status > 0);
    assert.deepEqual(
      result.commands.map(({ command }) => command),
      ["view"],
    );
    assert.notEqual(result.stderr.trim(), "");
  }
});

test("a rejected publish fails visibly even after a version lookup reports absence", async (t) => {
  const result = await runPublish(t, "failed-publish");
  assert.ok(result.status > 0);
  assert.deepEqual(
    result.commands.map(({ command }) => command),
    ["view", "publish"],
  );
  assert.notEqual(result.stderr.trim(), "");
});

test("a registry-installed CLI verifies its version and executable at the complete published SHA", async (t) => {
  const { cliPath, root } = await createInstalledPackage(t, {
    ...packageManifest,
    graitSourceRevision: revision,
  });
  await createMockRegistry(t, { root });
  const calls = createMockSource(t);
  const provenance = await installedProvenance({
    cliPath,
    searchParents: false,
  });
  assert.equal(provenance?.revision, revision);
  assert.ok(calls.some((url) => url.endsWith("/" + revision + "/dist/cli.mjs")));
});

test("GitHub Packages verifies a CI-built release without a tracked executable", async (t) => {
  const built = { ...packageManifest, graitDistribution: "ci-tarball-v1" };
  const { cliPath, root } = await createInstalledPackage(t, {
    ...built,
    graitSourceRevision: revision,
  });
  await createMockRegistry(t, { root, releaseManifest: built });
  createMockSource(t, { manifest: built, executable: null });
  const provenance = await installedProvenance({ cliPath, searchParents: false }).catch(
    () => undefined,
  );
  assert.equal(
    provenance?.revision,
    revision,
    "Official release bytes establish the exact source SHA",
  );
  await writeFile(cliPath, cli + "// Local change\n");
  const modified = await installedProvenance({ cliPath, searchParents: false }).catch(
    () => undefined,
  );
  assert.equal(modified, undefined, "A matching package record must not mask modified bytes");
});

test("registry provenance rejects missing metadata and upstream version or executable mismatches", async (t) => {
  const installed = { ...packageManifest, graitSourceRevision: revision };
  for (const [label, manifest, upstream] of [
    ["missing metadata", packageManifest, {}],
    ["invalid source SHA", { ...installed, graitSourceRevision: revision.slice(0, 12) }, {}],
    ["version mismatch", installed, { version: "3.4.6" }],
    ["bundle mismatch", installed, { executable: cli + "/* changed */\n" }],
  ]) {
    await t.test(label, async (subtest) => {
      const { cliPath, root } = await createInstalledPackage(subtest, manifest);
      await createMockRegistry(subtest, { root });
      createMockSource(subtest, upstream);
      // Either an explicit validation failure or absence prevents setup from
      // trusting the package. A returned revision would allow an invalid pin.
      const provenance = await installedProvenance({
        cliPath,
        searchParents: false,
      }).catch(() => undefined);
      assert.equal(provenance, undefined);
    });
  }
});

test("registry provenance rejects an equivalent commit that differs from the published SHA", async (t) => {
  const { cliPath, root } = await createInstalledPackage(t, {
    ...packageManifest,
    graitSourceRevision: equivalentRevision,
  });
  await createMockRegistry(t, { root });
  createMockSource(t, { revisions: [revision, equivalentRevision] });
  const provenance = await installedProvenance({ cliPath, searchParents: false }).catch(
    () => undefined,
  );
  assert.equal(
    provenance,
    undefined,
    "Identical upstream files cannot establish the published SHA",
  );
});

test("registry provenance fails if the exact canonical npm archive cannot be retrieved", async (t) => {
  const { cliPath, root } = await createInstalledPackage(t, {
    ...packageManifest,
    graitSourceRevision: revision,
  });
  await createMockRegistry(t, { root, unavailable: true });
  createMockSource(t);
  const provenance = await installedProvenance({ cliPath, searchParents: false }).catch(
    () => undefined,
  );
  assert.equal(provenance, undefined, "A local package alone cannot establish the published SHA");
});

test("a scoped package installed directly from Git still uses its full canonical lockfile pin", async (t) => {
  const { cliPath, root } = await createInstalledPackage(t, packageManifest);
  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        [`node_modules/${npmName}`]: {
          resolved: `git+https://github.com/rodush/grait.git#${revision}`,
        },
      },
    }),
  );
  t.mock.method(globalThis, "fetch", async () => {
    assert.fail("A Git lockfile already identifies the canonical source commit");
  });
  const provenance = await installedProvenance({
    cliPath,
    searchParents: false,
  });
  assert.equal(provenance?.revision, revision);
  assert.equal(fetch.mock.callCount(), 0);
});
