import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { installedProvenance } from "../src/installation-revision.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const registry = "https://npm.pkg.github.com";
const npmName = "@rodush/grait";
const release = "3.4.5";
const revision = "f9".repeat(20);
const cli = "#!/usr/bin/env node\nconsole.log('prebuilt');\n";
const repository = { type: "git", url: "https://github.com/rodush/grait.git" };
const packageManifest = {
  name: npmName,
  version: release,
  repository,
  bin: { grait: "dist/cli.mjs" },
  files: ["dist/", "LICENSE"],
  publishConfig: { registry },
};

// Only the checked-in test uses this registry client. Publication calls merely
// capture the package that npm would read, with no route to a live registry.
const npmFixture = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [command, ...args] = process.argv.slice(2);
const status = process.env.FIXTURE_REGISTRY_STATUS;
const record = { command, args };
if (command === "publish") {
  const pos = args.find((value) => !value.startsWith("-") && fs.existsSync(path.resolve(value)));
  const dir = path.resolve(pos || ".");
  record.manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json")));
  record.cli = fs.readFileSync(path.join(dir, "dist/cli.mjs"), "utf8");
  record.readme = fs.existsSync(path.join(dir, "README.md"));
  record.license = fs.existsSync(path.join(dir, "LICENSE"));
}
fs.appendFileSync(process.env.FIXTURE_REGISTRY_CALLS, JSON.stringify(record) + "\\n");
if (command === "view") {
  if (status === "existing") {
    console.log(JSON.stringify(["3.4.5"]));
  } else {
    const code = status === "auth" ? "E401" : status === "network" ? "ECONNRESET" : "E404";
    console.log(JSON.stringify({ error: { code, summary: "registry response" } }));
    console.error("npm error code " + code);
    process.exitCode = 1;
  }
} else if (command === "publish") {
  if (status === "failed-publish") {
    console.error("npm error code E403");
    process.exitCode = 1;
  }
} else {
  throw new Error("Unexpected registry client command");
}
`;

/** Allocate and clean a scratch directory owned by the test. */
async function scratch(t) {
  const folder = await mkdtemp(join(tmpdir(), "grait-package-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** Execute a local Git command and return its stdout. */
function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** Exercise the publish entry point in a committed local checkout. */
async function runPublish(t, status) {
  const root = await scratch(t);
  const npm = join(root, "bin", "npm");
  const calls = join(root, "registry.jsonl");
  const checkout = join(root, "checkout");
  const script = "scripts/publish-package.mjs";
  const entry = join(source, script);
  // A missing feature should be an acceptance assertion on the baseline.
  assert.ok(existsSync(entry), "Expected a deterministic package publishing entry point");
  await Promise.all([mkdir(dirname(npm)), mkdir(join(checkout, "dist"), { recursive: true })]);
  await mkdir(join(checkout, "scripts"));
  await Promise.all([
    writeFile(npm, npmFixture, { mode: 0o755 }),
    writeFile(join(checkout, "package.json"), JSON.stringify(packageManifest)),
    writeFile(join(checkout, "README.md"), "# Example\n"),
    writeFile(join(checkout, "LICENSE"), "Test license\n"),
    writeFile(join(checkout, "dist/cli.mjs"), cli, { mode: 0o755 }),
    copyFile(entry, join(checkout, script)),
  ]);
  git(checkout, ["init", "-q", "-b", "main"]);
  git(checkout, ["remote", "add", "origin", repository.url]);
  git(checkout, ["add", "."]);
  git(checkout, [
    "-c",
    "user.name=GRAIT Tests",
    "-c",
    "user.email=tests@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Publish fixture",
  ]);
  const sha = git(checkout, ["rev-parse", "HEAD"]);
  const result = spawnSync(process.execPath, [entry], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      PATH: [dirname(npm), process.env.PATH].join(delimiter),
      HOME: root,
      GITHUB_REPOSITORY: "rodush/grait",
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_NAME: "push",
      GITHUB_SHA: sha,
      GITHUB_WORKSPACE: checkout,
      GITHUB_ACTIONS: "true",
      NODE_AUTH_TOKEN: "fixture-registry-token",
      FIXTURE_REGISTRY_STATUS: status,
      FIXTURE_REGISTRY_CALLS: calls,
    },
  });
  const commands = existsSync(calls)
    ? (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse)
    : [];
  return { ...result, sha, commands };
}

test("package metadata targets GitHub Packages and packs only the runnable distribution", async (t) => {
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  assert.equal(manifest.name, npmName);
  assert.equal(manifest.repository.url, repository.url);
  assert.equal(manifest.publishConfig?.registry?.replace(/\/$/, ""), registry);
  assert.notEqual(manifest.private, true);
  assert.match(manifest.bin?.grait ?? "", /^(?:\.\/)?dist\/cli\.mjs$/);
  const cache = await scratch(t);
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
  for (const command of ["npm test", "npm run bundle:check"])
    assert.ok(workflow.jobs.validate.steps.some((step) => step.run === command));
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
  assert.ok(operation.readme && operation.license);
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

/** Create a scoped package as npm would place it under an install prefix. */
async function installedCLI(t, manifest) {
  const root = await scratch(t);
  const cliPath = join(root, "node_modules", npmName, "dist", "cli.mjs");
  const packageRoot = dirname(dirname(cliPath));
  await mkdir(dirname(cliPath), { recursive: true });
  await Promise.all([
    writeFile(cliPath, cli),
    writeFile(join(packageRoot, "package.json"), JSON.stringify(manifest)),
  ]);
  return { root, cliPath };
}

/** Serve only canonical immutable source URLs for the claimed release. */
function mockSource(t, { version = release, executable = cli } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    calls.push(parsed.href);
    const prefix = `/rodush/grait/${revision}/`;
    if (parsed.hostname !== "raw.githubusercontent.com" || !parsed.pathname.startsWith(prefix))
      return new Response(null, { status: 404 });
    if (parsed.pathname === prefix + "package.json")
      return Response.json({ ...packageManifest, version });
    return new Response(parsed.pathname === prefix + "dist/cli.mjs" ? executable : null, {
      status: parsed.pathname === prefix + "dist/cli.mjs" ? 200 : 404,
    });
  });
  return calls;
}

test("a registry-installed CLI verifies its version and executable at the complete published SHA", async (t) => {
  const { cliPath } = await installedCLI(t, {
    ...packageManifest,
    graitSourceRevision: revision,
  });
  const calls = mockSource(t);
  const provenance = await installedProvenance({
    cliPath,
    searchParents: false,
  });
  assert.equal(provenance?.revision, revision);
  assert.equal(calls.length, 2);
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
      const { cliPath } = await installedCLI(subtest, manifest);
      mockSource(subtest, upstream);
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

test("a scoped package installed directly from Git still uses its full canonical lockfile pin", async (t) => {
  const { cliPath, root } = await installedCLI(t, packageManifest);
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
