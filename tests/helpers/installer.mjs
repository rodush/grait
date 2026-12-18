import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { applicationFiles } from "./cli-adoption-fixture.mjs";
import { createSetupServiceFixture } from "./setup-fixture.mjs";

export const sourceRoot =
  process.env.GRAIT_TEST_SOURCE_ROOT || fileURLToPath(new URL("../..", import.meta.url));

export const revision = "a1".repeat(20);

const otherRevision = "b2".repeat(20);

export const target = "acme/service";

const sourceRepository = "rodush/grait";

export const recordPath = ".grait/installation.json";

export const initAt = (pin) => [
  "init",
  "--repo",
  target,
  "--revision",
  pin,
  "--harness",
  "codex",
  "--maintainers",
  "operator",
  "--no-browser",
];

export const init = initAt(revision);

export const application = {
  "AGENTS.md": "# Application conventions\n\nRun the documented application tests.\n",
  "app/build.gradle.kts": "// Existing Kotlin application\n",
  ".github/workflows/app.yml": "name: Application\non: [push]\njobs: {}\n",
};

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const localApps = Object.fromEntries(
  ["writer", "reviewer"].map((role, index) => [
    role,
    {
      name: `grait-${role}`,
      slug: `grait-${role}`,
      id: (index + 1) * 100,
      clientId: `Iv1.${role}`,
      pem: privateKey.export({ type: "pkcs8", format: "pem" }),
      phase: "installed",
      installed: true,
    },
  ]),
);

// The API fixture models a remote default-branch snapshot independently from
// changes in the applying checkout, including GitHub's workflow run response.
const remoteService = `
import { readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
const stateFile = process.env.GRAIT_SETUP_FIXTURE_STATE;
const stateAtStart = JSON.parse(readFileSync(stateFile, "utf8"));
if (stateAtStart.interruptAtRecord) {
  const originalRename = fs.rename;
  fs.rename = async (source, destination) => {
    await originalRename(source, destination);
    if (destination === join(stateAtStart.targetRoot, ".grait/installation.json"))
      process.kill(process.pid, "SIGKILL");
  };
  syncBuiltinESMExports();
}
if (process.env.GRAIT_FIXTURE_TERMINAL === "1") {
  process.stdin.isTTY = true;
  process.stdout.isTTY = true;
}
const request = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const parsed = new URL(url);
  const path = parsed.pathname.slice(1);
  const prefix = "repos/acme/service/";
  const artifactPrefix = "repos/rodush/grait/";
  const method = options.method || "GET";
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const raw = parsed.hostname === "raw.githubusercontent.com" && path.startsWith("rodush/grait/");
  if (raw || (parsed.hostname === "api.github.com" && path.startsWith(artifactPrefix))) {
    const endpoint = path.slice(raw ? "rodush/grait/".length : artifactPrefix.length);
    const commitRef = endpoint.startsWith("commits/") ? endpoint.slice("commits/".length) : null;
    const isContents = endpoint === "contents/dist/cli.mjs";
    const rawRef = raw && endpoint.endsWith("/dist/cli.mjs") ? endpoint.split("/")[0] : null;
    const rawManifestRef = raw && endpoint.endsWith("/package.json") ? endpoint.split("/")[0] : null;
    const ref = commitRef ?? (isContents ? parsed.searchParams.get("ref") : rawRef || rawManifestRef);
    const sha = ref && state.sourceCommits.find((candidate) => candidate.startsWith(ref));
    state.calls.push({ path, method, query: parsed.search });
    writeFileSync(stateFile, JSON.stringify(state));
    if (method !== "GET" || !sha) return Response.json({ message: "Not Found" }, { status: 404 });
    if (commitRef) return Response.json({ sha });
    if (rawManifestRef) {
      const manifest = JSON.parse(readFileSync(join(dirname(state.runningCLI), "../package.json"), "utf8"));
      delete manifest.graitSourceRevision;
      return Response.json(manifest);
    }
    let executable = readFileSync(state.runningCLI);
    if (sha !== state.installedRevision)
      executable = Buffer.concat([executable, Buffer.from("\\n// Bundle at the other commit\\n")]);
    if (raw || options.headers?.Accept?.includes("raw"))
      return new Response(executable);
    return Response.json({ encoding: "base64", content: executable.toString("base64") });
  }
  if (parsed.hostname === "api.github.com" && path === "graphql" && method === "POST") {
    const { query, variables } = JSON.parse(options.body);
    if (query.includes("pullRequest(")) {
      const { configurationPR: pull } = state;
      const found =
        variables.owner === "acme" && variables.name === "service" &&
        variables.number === pull?.number;
      return Response.json({
        data: {
          repository: {
            pullRequest: found ? {
              merged: pull.merged,
              mergeCommit: { oid: pull.merge_commit_sha },
              mergedBy: { __typename: pull.merged_by.type },
              baseRefName: pull.base.ref,
              baseRepository: { nameWithOwner: pull.base.repo.full_name },
            } : null,
          },
        },
      });
    }
  }
  if (parsed.hostname !== "api.github.com" || !path.startsWith(prefix))
    return request(url, options);
  const endpoint = path.slice(prefix.length);
  if (method === "PATCH" && endpoint === "actions/variables/AUTOMATION_ENABLED" &&
      state.interruptAtEnablement && JSON.parse(options.body).value === "true") {
    await request(url, options);
    process.kill(process.pid, "SIGKILL");
  }
  let value;
  let status = 200;
  if (state.rulesUnavailable && /^rulesets(?:\\/|$)/.test(endpoint)) {
    status = 403;
    value = { message: "Upgrade your GitHub plan to use rulesets on this private repository" };
  } else if (method === "POST" && endpoint === "rulesets") {
    state.rules ||= [];
    value = { ...JSON.parse(options.body), id: state.rules.length + 1, source: "acme/service" };
    state.rules.push(value);
  } else if (method === "PUT" && /^rulesets\\/\\d+$/.test(endpoint)) {
    const id = Number(endpoint.split("/").at(-1));
    value = state.rules?.find((rule) => rule.id === id);
    if (value) Object.assign(value, JSON.parse(options.body));
    else {
      status = 404;
      value = { message: "Not Found" };
    }
  } else if (method === "GET" && endpoint === "commits") {
    const ref = parsed.searchParams.get("sha");
    const name = parsed.searchParams.get("path");
    const sha = ref === state.defaultHead && name === ".grait/installation.json"
      ? state.installationCommit
      : null;
    value = sha ? [{ sha }] : [];
  } else if (method === "GET" && /^commits\\/[^/]+\\/pulls$/.test(endpoint)) {
    const sha = endpoint.split("/")[1];
    value = state.configurationPR && (state.associatedCommit ?? state.configurationPR.merge_commit_sha) === sha
      ? [state.configurationPR] : [];
    if (state.omitRestMergeCommit) value = value.map(({ number }) => ({ number }));
  } else if (method === "GET" && endpoint === "pulls") {
    value = state.configurationPR ? [state.configurationPR] : [];
    value = value.filter((pull) => !parsed.searchParams.get("state") ||
      parsed.searchParams.get("state") === "all" || parsed.searchParams.get("state") === pull.state);
  } else if (method === "GET" && endpoint === "pulls/99" && state.configurationPR) {
    value = { ...state.configurationPR };
    if (state.omitRestMergeCommit) delete value.merge_commit_sha;
  } else if (method === "GET" && endpoint === "pulls/99/files" && state.configurationPR) {
    value = state.configurationFiles;
  } else if (method === "GET" && endpoint === "commits/main") {
    value = { sha: state.defaultHead, parents: [{ sha: state.previousDefaultHead }] };
  } else if (method === "GET" && /^actions\\/workflows\\/[^/]+\\/runs$/.test(endpoint)) {
    value = { workflow_runs: [{ head_sha: state.defaultHead, conclusion: state.ciConclusion }] };
  } else if (method === "GET" && endpoint.startsWith("contents/")) {
    const name = decodeURIComponent(endpoint.slice("contents/".length));
    const ref = parsed.searchParams.get("ref") || "main";
    const sha = ref === "main" ? state.defaultHead : ref;
    const content = state.committedFiles[sha]?.[name];
    if (typeof content === "string") {
      value = { content: Buffer.from(content).toString("base64") };
    } else {
      status = 404;
      value = { message: "Not Found" };
    }
  } else return request(url, options);
  state.calls.push({ path, method, query: parsed.search });
  writeFileSync(stateFile, JSON.stringify(state));
  return Response.json(value, { status });
};
`;

async function copyInstallerDistribution(t) {
  const packageDirectory = await mkdtemp(join(tmpdir(), "grait-installer-package-"));
  t.after(() => rm(packageDirectory, { recursive: true, force: true }));
  const installedPackage = join(packageDirectory, "node_modules", "grait");
  await mkdir(join(installedPackage, "dist"), { recursive: true });
  const cli = join(installedPackage, "dist", "cli.mjs");
  await copyFile(join(sourceRoot, "dist/cli.mjs"), cli);
  await copyFile(join(sourceRoot, "package.json"), join(installedPackage, "package.json"));
  const manifest = JSON.parse(await readFile(join(installedPackage, "package.json"), "utf8"));
  const resolved = "git+https://github.com/" + sourceRepository + ".git#" + revision;
  const packages = {
    "node_modules/grait": { version: manifest.version, resolved, bin: manifest.bin },
  };
  await writeFile(
    join(packageDirectory, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }),
  );
  await writeFile(
    join(packageDirectory, "node_modules", ".package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages }),
  );

  return cli;
}

export async function createInstallerFixture(t, overrides = {}, distribution) {
  const {
    initial: installedPin = revision,
    next: nextPin = otherRevision,
    stack,
  } = distribution ?? {};
  const cli = distribution
    ? await distribution.install(installedPin)
    : await copyInstallerDistribution(t);
  const f = await createSetupServiceFixture({
    localApps,
    hidePublishingApps: true,
    projectStatuses: { review: "Review" },
    ...overrides,
  });
  t.after(() => f.close());
  for (const path of [
    "workflow.config.json",
    "scripts",
    "src",
    "automation",
    "config",
    "node_modules",
    "package.json",
    "package-lock.json",
    ".npmrc",
    ".agents",
    ".claude",
    ".codex",
    ".github/agents",
    ".github/skills",
    ".github/copilot-instructions.md",
  ]) {
    await rm(join(f.directory, path), { recursive: true, force: true });
  }
  await mkdir(join(f.directory, "app"));
  await mkdir(join(f.directory, ".github/workflows"));
  const projectFiles = stack ? { ...application, ...applicationFiles(stack) } : application;
  for (const [path, content] of Object.entries(projectFiles))
    await writeFile(join(f.directory, path), content);
  f.git(["add", "--all"]);
  f.git(["commit", "--quiet", "-m", "test: retain only adopting application artifacts"]);
  f.git(["remote", "add", "origin", "https://github.com/acme/service.git"]);
  f.git(["switch", "-c", "configuration"]);
  const initialHead = f.git(["rev-parse", "HEAD"]);
  const remoteFixture = join(f.directory, ".git/installer-remote.mjs");
  await writeFile(remoteFixture, remoteService);
  const cliEnv = {
    NODE_OPTIONS: `--import=${join(f.directory, "preload.mjs")} --import=${remoteFixture}`,
  };
  const entry = (executable) => relative(join(f.directory, "scripts"), executable);
  const cliArgs = (args) => ["--cwd", join(f.directory, "app"), ...args];
  const run = (args, executable = cli, env) =>
    f.run(entry(executable), cliArgs(args), { env: { ...cliEnv, ...env } });
  const spawnInstalled = (args, env) => f.spawn(entry(cli), cliArgs(args), { ...cliEnv, ...env });
  const syncDefault = async (ciConclusion) => {
    const defaultHead = f.git(["rev-parse", "HEAD"]);
    const paths = f.git(["ls-tree", "-r", "--name-only", defaultHead]).split("\n");
    const files = Object.fromEntries(
      paths.map((file) => [
        file,
        execFileSync("git", ["show", defaultHead + ":" + file], {
          cwd: f.directory,
          encoding: "utf8",
        }),
      ]),
    );
    const installationCommit = f.git(["log", "-1", "--format=%H", defaultHead, "--", recordPath]);
    const { committedFiles } = await f.state();
    await f.update({
      defaultHead,
      committedFiles: { ...committedFiles, [defaultHead]: files },
      installationCommit,
      ciConclusion,
    });
  };
  await f.update({
    runningCLI: cli,
    sourceCommits: [installedPin, nextPin],
    installedRevision: installedPin,
    targetRoot: f.directory,
    previousDefaultHead: initialHead,
  });
  await syncDefault("success");
  const commitConfiguration = async (mode) => {
    if (mode === "direct") f.git(["switch", "main"]);
    f.git(mode === "record-only" ? ["add", "--", recordPath] : ["add", "--all"]);
    f.git(["commit", "--quiet", "-m", "test: configuration"]);
    if (mode !== "direct") {
      const proposal = f.git(["rev-parse", "HEAD"]);
      f.git(["switch", "main"]);
      f.git(["merge", "--squash", "configuration"]);
      f.git(["commit", "--quiet", "-m", "test: operator merges GRAIT configuration (#99)"]);
      const mergeCommit = f.git(["rev-parse", "HEAD"]);
      const actor = { login: "operator", id: 42, type: "User" };
      const configurationFiles = f
        .git(["diff", "--name-status", initialHead, mergeCommit])
        .split("\n")
        .map((line) => {
          const [type, filename] = line.split("\t");
          return { filename, status: type === "A" ? "added" : "modified" };
        });
      await f.update({
        configurationPR: {
          number: 99,
          state: "closed",
          merged: true,
          merged_at: "2026-11-20T10:00:00Z",
          merged_by: actor,
          user: actor,
          body: "Install GRAIT for this repository.",
          merge_commit_sha: mergeCommit,
          base: { ref: "main", sha: initialHead, repo: { full_name: target } },
          head: { ref: "configuration", sha: proposal, repo: { full_name: target } },
        },
        configurationFiles,
      });
    }
    await syncDefault(mode === "direct" ? "success" : "failure");
  };
  const commitFollowup = async (message) => {
    f.git(["add", "--all"]);
    f.git(["commit", "--quiet", "-m", message]);
    await syncDefault("success");
  };
  return {
    ...f,
    run,
    cli,
    spawnInstalled,
    initialHead,
    mergeConfiguration: () => commitConfiguration("merged"),
    mergeRecordOnly: () => commitConfiguration("record-only"),
    commitDirectly: () => commitConfiguration("direct"),
    commitFollowup,
  };
}

export async function assertInactive(f) {
  assert.equal((await f.localState()).enabled, false);
  assert.equal(
    (await f.state()).variables.find(({ name }) => name === "AUTOMATION_ENABLED")?.value,
    "false",
  );
}

export async function interruptRulesetPrompt(t, f) {
  const child = f.spawnInstalled(["activate"], {
    GRAIT_FIXTURE_TERMINAL: "1",
    NO_COLOR: "1",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  t.after(() => clearTimeout(timer));
  let output = "";
  let interrupted = false;
  child.stderr.on("data", (chunk) => (output += chunk));
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (!interrupted && /type ['’]?completed|choose.+['’]completed/i.test(output)) {
      interrupted = true;
      child.kill("SIGINT");
    }
  });
  const [status, signal] = await once(child, "close");
  clearTimeout(timer);
  assert.ok(interrupted, "Reach the ruleset decision before interrupting activation");
  return { output, status, signal };
}
