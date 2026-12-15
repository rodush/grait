import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import { releaseTarball } from "./helpers/release-tarball.mjs";

await ensureBuiltCLI();

const source = fileURLToPath(new URL("../", import.meta.url));
const npmRegistry = "https://registry.npmjs.org";
const githubRegistry = "https://npm.pkg.github.com";
const packageName = "@rodush/grait";
const canonicalRepository = "rodush/grait";
const revision = "d3".repeat(20);
const otherRevision = "c9".repeat(20);
const sourceManifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));

/** Run a command with bounded output in a disposable test checkout. */
function run(cwd, env, command, args) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  return result;
}

/** Run Git without repository-global settings, hooks, or credentials. */
function git(cwd, env, ...args) {
  const result = run(cwd, env, "git", args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** Create a scratch repository and environment without real npm or GitHub credentials. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "grait-public-npm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const checkout = join(root, "checkout");
  await Promise.all([mkdir(bin), mkdir(checkout)]);
  const env = {
    PATH: [bin, process.env.PATH].join(delimiter),
    HOME: root,
    NPM_CONFIG_USERCONFIG: join(root, ".npmrc"),
    NPM_CONFIG_GLOBALCONFIG: join(root, "global-npmrc"),
    NPM_CONFIG_CACHE: join(root, "cache"),
    NPM_CONFIG_OFFLINE: "true",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    FIXTURE_LOG: join(root, "commands.jsonl"),
  };
  git(checkout, env, "init", "-q", "-b", "main");
  return { root, bin, checkout, env };
}

/** Read the recorded registry operations without depending on their implementation names. */
async function calls(env) {
  if (!existsSync(env.FIXTURE_LOG)) return [];
  return (await readFile(env.FIXTURE_LOG, "utf8")).trim().split("\n").map(JSON.parse);
}

/** Identify the jobs by the registry publishing permissions that the services require. */
async function publishingJobs() {
  const workflow = parse(await readFile(join(source, ".github/workflows/ci.yml"), "utf8"));
  const entries = Object.entries(workflow.jobs);
  return {
    workflow,
    github: entries.find(([, job]) => job.permissions?.packages === "write"),
    publicNpm: entries.find(([, job]) => job.permissions?.["id-token"] === "write"),
  };
}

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

const fakeNpm = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2);
const option = (name) => {
  const inline = args.find((value) => value.startsWith(name + "="));
  const index = args.indexOf(name);
  return inline ? inline.slice(name.length + 1) : index === -1 ? undefined : args[index + 1];
};
const operation = args[0] === "stage" && args[1] === "publish" ? "publish" : args[0];
if (operation === "install" && args.includes("--global") && !args.some((arg) => arg.includes("@rodush/grait"))) process.exit(0);
const requestedRegistry = (option("--@rodush:registry") ?? option("--registry") ?? process.env.NPM_CONFIG_REGISTRY ?? "https://registry.npmjs.org").replace(/\/$/, "");
const entry = { operation, requestedRegistry, args };
if (operation === "publish") {
  const target = args.find((arg) => !arg.startsWith("-") && fs.existsSync(arg)) ?? ".";
  const archive = fs.statSync(target).isFile();
  const read = (file) => archive
    ? execFileSync("tar", ["-xOzf", target, "package/" + file])
    : fs.readFileSync(path.join(target, file));
  if (archive) entry.digest = createHash("sha256").update(fs.readFileSync(target)).digest("hex");
  entry.manifest = JSON.parse(read("package.json"));
  entry.executable = read("dist/cli.mjs").toString();
  entry.files = archive ? execFileSync("tar", ["-tzf", target], { encoding: "utf8" }).trim().split("\n").map((file) => file.slice("package/".length)).sort() : [];
  entry.access = option("--access") ?? entry.manifest.publishConfig?.access;
  entry.publishRegistry = (option("--registry") ?? entry.manifest.publishConfig?.registry ?? requestedRegistry).replace(/\/$/, "");
}
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(entry) + "\n");
if (operation === "view") {
  if (requestedRegistry === process.env.FIXTURE_PRESENT) {
    if (args.includes("dist.attestations")) {
      console.log(JSON.stringify({ url: requestedRegistry + "/-/npm/v1/attestations/@rodush%2fgrait@7.8.9" }));
    } else {
      console.log(JSON.stringify(process.env.FIXTURE_RELEASE));
    }
  } else {
    console.log(JSON.stringify({ error: { code: "E404" } }));
    process.exitCode = 1;
  }
} else if (operation === "install") {
  if (requestedRegistry !== "https://registry.npmjs.org" || !args.includes(process.env.FIXTURE_SPEC)) {
    process.exitCode = 1;
  } else {
    const packageRoot = path.join(option("--prefix") ?? process.cwd(), "node_modules", "@rodush", "grait");
    fs.cpSync(process.env.FIXTURE_ARCHIVE, packageRoot, { recursive: true });
  }
} else if (operation !== "publish") {
  throw new Error("Unrecognized offline npm command " + operation);
}
`;

/** Make a local Git release with an explicit old and new version. */
async function releaseCheckout(t) {
  const f = await fixture(t);
  const { bin, checkout, env } = f;
  const executable = "#!/usr/bin/env node\nconsole.log('prebuilt');\n";
  const version = "7.8.9";
  const writeManifest = (version) =>
    writeFile(
      join(checkout, "package.json"),
      JSON.stringify({
        ...sourceManifest,
        graitDistribution: "ci-tarball-v1",
        version,
      }),
    );
  await Promise.all([
    writeFile(join(bin, "npm"), fakeNpm, { mode: 0o755 }),
    writeFile(join(checkout, "README.md"), "# Package fixture\n"),
    writeFile(join(checkout, "LICENSE"), "Test License\n"),
    writeFile(join(checkout, "development-only.txt"), "Do not ship\n"),
    writeManifest("7.8.8"),
  ]);
  const commit = (message, ...options) =>
    git(
      checkout,
      env,
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=tests@example.test",
      "commit",
      "-q",
      ...options,
      "-m",
      message,
    );
  git(checkout, env, "add", ".");
  commit("Previous version");
  await writeManifest(version);
  git(checkout, env, "add", "package.json");
  commit("Release version");
  await symlink(join(source, "scripts"), join(checkout, "scripts"));
  const sha = git(checkout, env, "rev-parse", "HEAD");
  Object.assign(env, {
    FIXTURE_RELEASE: version,
    GITHUB_REPOSITORY: canonicalRepository,
    GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_NAME: "push",
    GITHUB_SHA: sha,
    GITHUB_WORKSPACE: checkout,
    GITHUB_ACTIONS: "true",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.invalid/request",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-oidc-request",
  });
  const tarball = await releaseTarball(f.root, {
    manifest: { ...sourceManifest, version },
    executable,
    revision: sha,
  });
  const digest = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex");
  return { ...f, commit, version, executable, sha, tarball, digest };
}

/** Exercise the publisher using the artifact a retry would download from its original run. */
function runRelease(f, job, override = {}) {
  const { checkout, env, tarball } = f;
  const githubPackages = job.permissions?.packages === "write";
  const registry = githubPackages ? githubRegistry : npmRegistry;
  return run(
    checkout,
    {
      ...env,
      NPM_CONFIG_REGISTRY: registry,
      ...(githubPackages && { NODE_AUTH_TOKEN: "synthetic-registry-token" }),
      ...override,
    },
    process.execPath,
    [join(source, "scripts/publish-package.mjs"), "--registry=" + registry, "--tarball=" + tarball],
  );
}

test("the existing GitHub Packages release preserves its prebuilt package contract", async (t) => {
  const { github } = await publishingJobs();
  assert.ok(github);
  const f = await releaseCheckout(t);
  const result = runRelease(f, github[1]);
  assert.equal(result.status, 0, result.stderr);
  const upload = (await calls(f.env)).find(({ operation }) => operation === "publish");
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
    const activity = await calls(f.env);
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
  assert.deepEqual(await calls(f.env), []);
  f.commit("No version change", "--allow-empty");
  const unchanged = runRelease(f, job, {
    GITHUB_SHA: git(f.checkout, f.env, "rev-parse", "HEAD"),
  });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(await calls(f.env), []);
});

const packageSource = String.raw`import { readFile } from "node:fs/promises";
import { join } from "node:path";

globalThis.fetch = async (input) => {
  const url = new URL(input);
  const prefix = "/rodush/grait/" + process.env.FIXTURE_SOURCE_SHA + "/";
  if (url.hostname !== "raw.githubusercontent.com" || !url.pathname.startsWith(prefix))
    return new Response(null, { status: 404 });
  const path = url.pathname.slice(prefix.length);
  if (path === "package.json") return Response.json(JSON.parse(process.env.FIXTURE_SOURCE_MANIFEST));
  if (path !== "dist/cli.mjs" || process.env.FIXTURE_CI_BUILD === "1")
    return new Response(null, { status: 404 });
  return new Response(await readFile(join(process.env.FIXTURE_SOURCE, path)));
};
`;

/** Model a clean global installation whose exact release is available only on npmjs.org. */
async function publicInstall(t, { ciBuild = false } = {}) {
  const f = await fixture(t);
  const { bin, root, env } = f;
  const installed = join(root, "prefix", "lib", "node_modules", "@rodush", "grait");
  const archive = join(root, "registry-release");
  const preload = join(root, "source.mjs");
  const executable = join(installed, "dist", "cli.mjs");
  await Promise.all([
    mkdir(join(installed, "dist"), { recursive: true }),
    mkdir(join(archive, "dist"), { recursive: true }),
    writeFile(join(bin, "npm"), fakeNpm, { mode: 0o755 }),
    writeFile(preload, packageSource),
  ]);
  const { graitDistribution, ...legacyManifest } = sourceManifest;
  const canonicalManifest = ciBuild
    ? { ...legacyManifest, graitDistribution: "ci-tarball-v1" }
    : legacyManifest;
  const manifest = { ...canonicalManifest, graitSourceRevision: revision };
  if (manifest.publishConfig) {
    manifest.publishConfig = { ...manifest.publishConfig, registry: npmRegistry, access: "public" };
  }
  await Promise.all(
    [installed, archive].flatMap((dir) => [
      writeFile(join(dir, "package.json"), JSON.stringify(manifest)),
      copyFile(join(source, "dist", "cli.mjs"), join(dir, "dist", "cli.mjs")),
    ]),
  );
  Object.assign(env, {
    NODE_OPTIONS: "--import=" + preload,
    FIXTURE_SOURCE: source,
    FIXTURE_SOURCE_SHA: revision,
    FIXTURE_SOURCE_MANIFEST: JSON.stringify(canonicalManifest),
    FIXTURE_CI_BUILD: ciBuild ? "1" : "0",
    FIXTURE_ARCHIVE: archive,
    FIXTURE_SPEC: packageName + "@" + sourceManifest.version,
  });
  const preview = () =>
    run(f.checkout, env, process.execPath, [
      executable,
      "init",
      "--plan",
      "--repo",
      "example/project",
      "--harness",
      "codex",
      "--maintainers",
      "example",
      "--no-browser",
    ]);
  return { ...f, manifest, archive, installed, executable, preview };
}

test("a credential-free public npm installation verifies the source SHA and previews init", async (t) => {
  const f = await publicInstall(t);
  const version = run(f.checkout, f.env, process.execPath, [f.executable, "--version"]);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), sourceManifest.version);
  const preview = f.preview();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, new RegExp(revision));
  assert.match(preview.stdout, /\.github\/workflows\/grait\.yml/);
  const registryCalls = await calls(f.env);
  assert.ok(
    registryCalls.some(
      ({ args, requestedRegistry }) =>
        requestedRegistry === npmRegistry && args.includes(f.env.FIXTURE_SPEC),
    ),
  );
  assert.equal(git(f.checkout, f.env, "status", "--porcelain"), "");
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
    (await calls(f.env)).some(({ requestedRegistry }) => requestedRegistry === npmRegistry),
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
  assert.equal(git(f.checkout, f.env, "status", "--porcelain"), "");
});

test("a CI-built public npm release previews its source SHA without a committed executable", async (t) => {
  const f = await publicInstall(t, { ciBuild: true });
  const preview = f.preview();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, new RegExp(revision));
  assert.equal(git(f.checkout, f.env, "status", "--porcelain"), "");

  const { graitDistribution, ...legacy } = JSON.parse(f.env.FIXTURE_SOURCE_MANIFEST);
  f.env.FIXTURE_SOURCE_MANIFEST = JSON.stringify(legacy);
  assert.notEqual(
    f.preview().status,
    0,
    "The canonical source must corroborate the new distribution",
  );
});
