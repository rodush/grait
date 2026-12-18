import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { parseBlock } from "../../scripts/lib/policy.mjs";
import { createHandoff, handoffToImplementer } from "../../scripts/lib/tdd.mjs";

const sourceRoot =
  process.env.GRAIT_TEST_SOURCE_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const realGit = realpathSync(
  process.env.PATH.split(":")
    .map((entry) => join(entry, "git"))
    .find((entry) => existsSync(entry)),
);
const defaultStatuses = {
  backlog: "Backlog",
  ready: "Ready",
  inProgress: "In Progress",
  review: "In Review",
  done: "Done",
};

const COMMAND_LOG_SUFFIX = ".commands.jsonl";
const WRITER_INSTALLATION_TOKEN = "synthetic-writer-installation";
const GIT_INTERCEPT_COMMAND = "git-intercept";
/** Credential variables that each recorded command reports when they are set. */
const CREDENTIAL_NAMES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "PROJECT_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "COPILOT_PROVIDER_API_KEY",
  "COPILOT_PROVIDER_BASE_URL",
  "COPILOT_PROVIDERS_CONFIG",
  "COPILOT_MODEL",
  "COPILOT_OFFLINE",
];

/**
 * Reads the append-only log of commands that the fake executables recorded.
 * @param {string} statePath - Path of the fixture state file.
 * @returns {Promise<object[]>} Recorded commands in call order.
 */
async function readCommandLog(statePath) {
  const text = await readFile(`${statePath}${COMMAND_LOG_SUFFIX}`, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// Expand the Copilot profile fixture's explicit shorthand into the same
// committed-head Red handoff shape produced by independent verification.
function expandSyntheticRed(comment) {
  if (
    !comment.body?.startsWith("<!-- workflow-state:v1 -->") ||
    !comment.body.includes('"accepted-red"')
  )
    return comment;
  const record = parseBlock(comment.body, "json");
  const tdd = record.tdd;
  if (tdd?.evidence?.length !== 1 || tdd.evidence[0] !== "accepted-red") return comment;

  const expectedFailures = ["tests/synthetic-acceptance.test.mjs::accepted behavior"];
  const handoff = createHandoff(tdd);
  record.tdd = handoffToImplementer(
    { ...handoff, expectedFailures },
    {
      issue: handoff.issue,
      acceptanceDigest: handoff.acceptanceDigest,
      head: handoff.head,
      baseline: handoff.baseline,
      phase: "red",
      baselinePassed: true,
      passed: [],
      failed: expectedFailures.map((id) => ({ id, kind: "assertion" })),
    },
    expectedFailures,
  );
  return {
    ...comment,
    body: "<!-- workflow-state:v1 -->\n\n```json\n" + JSON.stringify(record) + "\n```",
  };
}

/**
 * Creates an isolated project fixture and its setup-test helpers.
 * @param {Object.<string, *>} [overrides={}] - Fixture state and behavior overrides.
 * @returns {Promise<object>} The temporary project and helpers for inspecting and changing it.
 */
export async function createSetupServiceFixture(overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "grait-setup-acceptance-"));
  await mkdir(join(directory, "bin"));
  await writeFile(join(directory, "bin/package.json"), JSON.stringify({ type: "commonjs" }));
  await mkdir(join(directory, ".github"));
  const git = spawnSync("git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: directory,
    encoding: "utf8",
  });
  if (git.status !== 0) throw new Error("Unable to initialize local acceptance repository");
  await cp(join(sourceRoot, "scripts"), join(directory, "scripts"), { recursive: true });
  await mkdir(join(directory, "src"));
  await cp(join(sourceRoot, "src/setup-terminal.mjs"), join(directory, "src/setup-terminal.mjs"));
  await cp(join(sourceRoot, "config"), join(directory, "config"), { recursive: true });
  for (const filename of ["package.json", "package-lock.json", "workflow.config.json", ".npmrc"])
    await cp(join(sourceRoot, filename), join(directory, filename));
  await symlink(join(sourceRoot, "node_modules"), join(directory, "node_modules"), "dir");
  for (const path of [
    "automation",
    ".agents/skills",
    ".claude/agents",
    ".claude/skills",
    ".github/agents",
    ".github/skills",
    ".github/copilot-instructions.md",
    ".codex/agents",
    ".codex/config.toml",
  ]) {
    if (existsSync(join(sourceRoot, path))) {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await cp(join(sourceRoot, path), join(directory, path), { recursive: true });
    }
  }
  const config = JSON.parse(await readFile(join(directory, "workflow.config.json"), "utf8"));
  config.statuses = { ...defaultStatuses, ...overrides.projectStatuses };
  config.applicationMarker = "preserve-application-setting";
  config.controllerRepository = overrides.configured ? "acme/service" : null;
  config.humanOperators = overrides.configured ? ["operator"] : [];
  await writeFile(join(directory, "workflow.config.json"), JSON.stringify(config));
  await writeFile(
    join(directory, ".github/CODEOWNERS"),
    "# Application ownership\n* @application-owner\n/src/payments/ @acme/payments-team\n",
  );
  const statePath = join(directory, ".git/fixture-state.json");
  const state = {
    actor: { login: "operator", id: 42, type: "User" },
    repository: {
      id: 72,
      node_id: "repo-node",
      name: "service",
      full_name: "acme/service",
      owner: { login: "acme", type: "Organization", id: 73, node_id: "owner-node" },
      permissions: { admin: true, push: true },
      default_branch: "main",
      fork: false,
    },
    variables: [{ name: "AUTOMATION_ENABLED", value: "false" }],
    // Activated fixtures can publish reviews, which compare main with its remote.
    localDefaultBranchFetch: Boolean(overrides.localApps && overrides.localEnabled),
    calls: [],
    createdProjects: 0,
    ...overrides,
    rules: (overrides.rules || []).map((rule) => ({
      target: /release tags?/i.test(rule.name) ? "tag" : "branch",
      source_type: "Repository",
      ...rule,
    })),
    projectStatusNames: Object.values(config.statuses),
  };
  const initialCommands = state.commands ?? [];
  delete state.commands;
  await writeFile(statePath, JSON.stringify(state));
  await writeFile(
    `${statePath}${COMMAND_LOG_SUFFIX}`,
    initialCommands.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );
  await writeFile(join(directory, "preload.mjs"), preload);
  for (const name of ["gh", "npm", "codex", "claude", "copilot", GIT_INTERCEPT_COMMAND])
    await writeFile(join(directory, "bin", name), commandStub, { mode: 0o755 });
  await writeFile(join(directory, "bin/git"), gitStub, { mode: 0o755 });
  spawnSync("git", ["config", "user.name", "GRAIT Acceptance"], { cwd: directory });
  spawnSync("git", ["config", "user.email", "acceptance@example.invalid"], { cwd: directory });
  if (overrides.localApps) {
    await mkdir(join(directory, ".git/grait-setup"), { mode: 0o700 });
    await writeFile(
      join(directory, ".git/grait-setup/session.json"),
      JSON.stringify({
        version: 1,
        repo: "acme/service",
        enabled: Boolean(overrides.localEnabled),
        apps: overrides.localApps,
      }),
      { mode: 0o600 },
    );
  }
  await writeFile(join(directory, ".gitignore"), "node_modules\n");
  const added = spawnSync("git", ["add", "--all"], { cwd: directory, encoding: "utf8" });
  const committed = spawnSync(
    "git",
    [
      "-c",
      "user.name=GRAIT Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "test: prepare isolated setup fixture",
    ],
    { cwd: directory, encoding: "utf8" },
  );
  if (added.status !== 0 || committed.status !== 0)
    throw new Error("Unable to commit local acceptance fixture");
  const baseEnvironment = {
    ...process.env,
    PATH: `${join(directory, "bin")}:${process.env.PATH}`,
    GH_TOKEN: "synthetic-setup-token",
    GITHUB_TOKEN: "",
    PROJECT_TOKEN: "synthetic-project-token",
    GH_HOST: "github.com",
    GITHUB_API_URL: "https://api.github.com",
    GRAIT_SETUP_FIXTURE_STATE: statePath,
    GRAIT_FIXTURE_REAL_GIT: realGit,
    NODE_OPTIONS: `--import=${join(directory, "preload.mjs")}`,
    GH_AW_BINARY: "",
    CI: "true",
  };
  return {
    directory,
    config,
    /**
     * Reads the persisted fixture state.
     * @returns {Promise<object>} Current fixture state.
     */
    async state() {
      return {
        ...JSON.parse(await readFile(statePath, "utf8")),
        commands: await readCommandLog(statePath),
      };
    },
    /**
     * Runs a setup script with the fixture environment.
     * @param {string} entry - Setup script path relative to the project.
     * @param {string[]} [args=[]] - Script arguments.
     * @param {{input: string=, env: Object.<string, (string|undefined)>=}} [options={}] - Input and environment overrides.
     * @returns {Promise<{ status: number | null, output: string }>} Exit status and combined output.
     */
    async run(entry, args = [], { input = "", env = {} } = {}) {
      const result = spawnSync(process.execPath, [join(directory, "scripts", entry), ...args], {
        cwd: directory,
        env: { ...baseEnvironment, ...env },
        input,
        timeout: 30_000,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      });
      if (result.error) throw result.error;
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    },
    /**
     * Starts a setup script as a child process.
     * @param {string} entry - Setup script path relative to the project.
     * @param {string[]} args - Script arguments.
     * @param {Object.<string, (string|undefined)>} env - Environment overrides.
     * @returns {module:node:child_process.ChildProcess} The started child process.
     */
    spawn(entry, args, env) {
      return spawn(process.execPath, [join(directory, "scripts", entry), ...args], {
        cwd: directory,
        env: { ...baseEnvironment, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    },
    /**
     * Reads a UTF-8 file from the fixture project.
     * @param {string} path - Project-relative file path.
     * @returns {Promise<string>} File contents.
     */
    async read(path) {
      return readFile(join(directory, path), "utf8");
    },
    /**
     * Merges changes into the persisted fixture state.
     * @param {Object.<string, *>} changes - State fields to update.
     * @returns {Promise<void>} Resolves after the updated state is written.
     */
    async update({ commands, ...changes }) {
      if (commands)
        await writeFile(
          `${statePath}${COMMAND_LOG_SUFFIX}`,
          commands.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
        );
      const current = JSON.parse(await readFile(statePath, "utf8"));
      const updated = { ...current, ...changes };
      if (changes.issueComments)
        updated.issueComments = changes.issueComments.map(expandSyntheticRed);
      await writeFile(statePath, JSON.stringify(updated));
    },
    /**
     * Reads the locally persisted workflow state.
     * @returns {Promise<object>} Workflow state from the fixture repository.
     */
    async localState() {
      return JSON.parse(await readFile(join(directory, ".git/grait-setup/session.json"), "utf8"));
    },
    /**
     * Runs a Git command in the fixture repository.
     * @param {string[]} args - Arguments passed to Git.
     * @returns {string} Trimmed Git output.
     */
    git(args) {
      const result = spawnSync(realGit, args, { cwd: directory, encoding: "utf8" });
      if (result.status !== 0) throw new Error("Local fixture Git command failed");
      return result.stdout.trim();
    },
    /**
     * Removes the temporary project fixture.
     * @returns {Promise<void>} Resolves after fixture files are removed.
     */
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export const bootstrapArguments = [
  "--repo",
  "acme/service",
  "--project-owner",
  "acme",
  "--maintainers",
  "operator",
  "--writer-login",
  "grait-writer[bot]",
  "--reviewer-login",
  "grait-reviewer[bot]",
  "--apply",
];

const preload = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const statePath = process.env.GRAIT_SETUP_FIXTURE_STATE;
const save = state => writeFileSync(statePath, JSON.stringify(state));
globalThis.fetch = async (url, options = {}) => {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const parsed = new URL(url);
  if (parsed.hostname !== "api.github.com") throw new Error("Live network disabled in acceptance tests");
  const path = parsed.pathname.replace(/^\\//, "");
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : undefined;
  const bearer = options.headers?.Authorization || "";
  const identity = bearer.includes("synthetic-writer-installation") ? "writer" : bearer.includes("synthetic-reviewer-installation") ? "reviewer" : "human";
  const jwt = bearer.replace(/^Bearer /, "");
  let issuer;
  try { issuer = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url")).iss; } catch {}
  const role = String(issuer).includes("reviewer") || String(issuer) === "200" ? "reviewer" : "writer";
  const app = (role) => {
    const defaultId = role === "writer" ? 100 : 200;
    const saved = state.localApps?.[role];
    return {
      id: saved?.id || defaultId,
      slug: "grait-" + role,
      client_id: saved?.clientId || "Iv1." + role,
      owner: state.repository.owner,
      permissions: { contents: role === "writer" ? "write" : "read", issues: "write", pull_requests: "write", metadata: "read", ...(role === "writer" ? { statuses: "write" } : {}) },
      ...state.remoteApps?.[role],
    };
  };
  const bot = (role) => ({
    id: role === "writer" ? 10001 : 20001,
    login: app(role).slug + "[bot]",
    type: "Bot",
    ...state.remoteBots?.[role],
  });
  state.calls.push({ path, method, body, identity, query: parsed.search });
  let value;
  let status = 200;
  if (method === "GET" && path === "apps/github-actions") value = { id: 7, slug: "github-actions" };
  else if (method === "GET" && path === "user") value = identity === "human" ? state.actor : bot(identity);
  else if (method === "GET" && path === "app" && issuer) value = app(role);
  else if (method === "GET" && path.startsWith("users/")) {
    const login = decodeURIComponent(path.split("/")[1]);
    const botRole = ["writer", "reviewer"].find((candidate) => bot(candidate).login === login);
    if (botRole) value = bot(botRole);
    else if (login.endsWith("[bot]")) {
      status = 404;
      value = { message: "Unknown App bot" };
    } else value = login === "acme" ? state.repository.owner : state.users?.[login] ?? { login, id: 42, type: "User", node_id: "human-node" };
  }
  else if (method === "GET" && path.startsWith("user/")) {
    const id = Number(path.split("/")[1]);
    const botRole = ["writer", "reviewer"].find((candidate) => bot(candidate).id === id);
    if (botRole) value = bot(botRole);
    else {
      status = 404;
      value = { message: "Unknown App bot" };
    }
  }
  else if (method === "GET" && path === "repos/acme/service") value = state.repository;
  else if (method === "GET" && path === "repos/acme/service/issues/1") value = state.issue;
  else if (method === "GET" && path === "repos/acme/service/issues/1/comments") value = state.issueComments || [];
  else if (method === "GET" && path === "repos/acme/service/issues/1/dependencies/blocked_by") value = [];
  else if (method === "GET" && path === "repos/acme/service/actions/variables") value = { variables: state.variables };
  else if (method === "GET" && path === "repos/acme/service/actions/secrets") value = { secrets: state.secrets || [] };
  else if (method === "GET" && path.endsWith("/environments/release/secrets")) value = { secrets: state.releaseSecrets || [] };
  else if (method === "GET" && path === "repos/acme/service/installation") {
    const saved = state.localApps?.[role];
    value = { id: (saved?.id || 100) + 1000, app_id: saved?.id || 100, account: { login: "acme" }, suspended_at: null, permissions: app(role).permissions, ...state.remoteInstallations?.[role] };
  }
  else if (method === "POST" && path.startsWith("app/installations/") && path.endsWith("/access_tokens")) {
    const role = path.includes("1200") ? "reviewer" : "writer";
    value = { token: "synthetic-" + role + "-installation", expires_at: new Date(Date.now() + 3600000).toISOString() };
  }
  else if (method === "GET" && path === "repos/acme/service/pulls") value = state.pullRequests || [];
  else if (method === "POST" && path === "repos/acme/service/pulls") {
    value = { number: 99, html_url: "https://github.com/acme/service/pull/99", user: identity === "writer" ? bot("writer") : state.actor, ...body };
    state.pullRequests = [...(state.pullRequests || []), value];
  }
  else if (method === "GET" && path === "repos/acme/service/commits/main") value = { sha: "a".repeat(40) };
  else if (method === "GET" && path === "repos/acme/service/actions/workflows/ci.yml/runs") value = { workflow_runs: state.ciRuns || [{ head_sha: "a".repeat(40), conclusion: "success" }] };
  else if (method === "GET" && path.startsWith("repos/acme/service/contents/")) {
    const name = path.split("/contents/")[1];
    const content = name === "workflow.config.json" && state.remoteConfiguration !== undefined ? state.remoteConfiguration : name === ".github/CODEOWNERS" && state.remoteOwners !== undefined ? state.remoteOwners : readFileSync(join(process.cwd(), name), "utf8");
    value = { content: Buffer.from(content).toString("base64") };
  }
  else if (path === "graphql") {
    const query = body.query;
    const project = { id: "project-node", number: 12, url: "https://github.com/orgs/acme/projects/12", shortDescription: "[agent-controller:acme/service]" };
    if (query.includes("createProjectV2(")) {
      state.createdProjects += 1;
      value = { data: { createProjectV2: { projectV2: project } } };
    } else if (query.includes("items(first:")) value = { data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: state.projectItems || [] } } } };
    else if (query.includes("fields(first:")) {
      if (state.failProjectDetails) {
        status = 503;
        value = { message: "Synthetic interrupted setup" };
      } else value = { data: { node: { ...project, fields: { nodes: [{ id: "status-node", name: "Status", options: state.projectStatusNames.map(name => ({ id: name, name })) }] }, views: { nodes: [{ id: "view-node", name: "Kanban", layout: "BOARD_LAYOUT" }] } } } };
    } else if (query.includes("repositoryOwner(")) value = { data: { repositoryOwner: { projectV2: project } } };
    else if (query.includes("node(id:")) value = { data: { node: project } };
    else value = { data: { ok: true } };
  }
  else if (path === "repos/acme/service/rulesets" || path.startsWith("repos/acme/service/rulesets/")) {
    state.rules ||= [];
    const detail = path !== "repos/acme/service/rulesets";
    const id = detail ? Number(path.split("/").at(-1)) : null;
    const index = state.rules.findIndex(rule => rule.id === id);
    if (!detail && method === "GET") value = state.rules;
    else if (!detail && method === "POST") {
      const next = Math.max(0, ...state.rules.map(rule => rule.id)) + 1;
      value = { ...body, id: next, source: "acme/service", source_type: "Repository" };
      state.rules.push(value);
      status = 201;
    } else if (index >= 0 && method === "PUT") {
      value = { ...state.rules[index], ...body };
      state.rules[index] = value;
    } else if (index >= 0 && method === "GET") value = state.rules[index];
    else if (index >= 0 && method === "DELETE") {
      state.rules.splice(index, 1);
      save(state);
      return new Response(null, { status: 204 });
    } else {
      status = 404;
      value = { message: "Synthetic ruleset not found" };
    }
  }
  else if (method === "GET" && path === "repos/acme/service/labels") value = [];
  else if (method === "GET" && path.startsWith("apps/")) {
    const slug = path.slice(5);
    if (state.hidePublishingApps) {
      status = 404;
      value = { message: "Not Found" };
    } else value = { id: slug.includes("reviewer") ? 200 : 100, slug, owner: state.repository.owner };
  }
  else if (method === "GET" && path === "repos/acme/service/issues/900/comments") {
    value = [{ id: 901, user: { login: "operator" }, body: '<!-- workflow-state:v1 -->\\n\\n' + '\\u0060\\u0060\\u0060json\\n' + JSON.stringify({ version: 1, number: 900, reservations: [{ operation: "preserved" }] }) + '\\n\\u0060\\u0060\\u0060' }];
  }
  else if (method === "POST" && path === "repos/acme/service/actions/variables") {
    state.variables.push(body);
    value = {};
  }
  else if (method === "PATCH" && path.startsWith("repos/acme/service/actions/variables/")) {
    const name = path.split("/").at(-1);
    const found = state.variables.find(item => item.name === name);
    if (found) found.value = body.value;
    else state.variables.push({ name, value: body.value });
    value = {};
  }
  else if (method === "PATCH" && path === "repos/acme/service") value = {};
  else if (["POST", "PUT", "PATCH"].includes(method) && /^repos\\/acme\\/service\\/(rulesets|labels|environments)/.test(path)) value = {};
  else {
    status = 404;
    value = { message: "Unsupported local acceptance route" };
  }
  save(state);
  return Response.json(value, { status });
};
`;

const commandStub = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const statePath = process.env.GRAIT_SETUP_FIXTURE_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const command = basename(process.argv[1]) === "${GIT_INTERCEPT_COMMAND}" ? "git" : basename(process.argv[1]);
appendFileSync(statePath + "${COMMAND_LOG_SUFFIX}", JSON.stringify({ command, args, cwd: process.cwd(), identity: process.env.GH_TOKEN === "${WRITER_INSTALLATION_TOKEN}" ? "writer" : "human", credentialNames: ${JSON.stringify(CREDENTIAL_NAMES)}.filter(name => process.env[name]) }) + "\\n");
if (command === "git") {
  const remoteIndex = args.indexOf("https://github.com/acme/service.git");
  if (state.localDefaultBranchFetch && args.includes("fetch") && remoteIndex !== -1 && args.includes("main")) {
    const local = args.map((arg, index) => index === remoteIndex ? "." : arg);
    const result = spawnSync(process.env.GRAIT_FIXTURE_REAL_GIT, local, { env: process.env, encoding: "utf8" });
    process.stderr.write(result.stderr || ""); process.exit(result.status === null ? 1 : result.status);
  }
  if (args.includes("fetch") || args.includes("clone")) { process.stderr.write("External Git network is disabled in the fixture\\n"); process.exit(2); }
  if (args.includes("push")) { if (state.failPush) process.exit(9); process.stdout.write("Synthetic branch push completed\\n"); process.exit(0); }
  const result = spawnSync(process.env.GRAIT_FIXTURE_REAL_GIT, args, { env: process.env, encoding: "utf8" });
  process.stdout.write(result.stdout || ""); process.stderr.write(result.stderr || ""); process.exit(result.status === null ? 1 : result.status);
}
if (command === "npm") {
  if (state.failTooling === args.join(" ")) process.exit(9);
  if (state.runningCLI && args.includes("install") && args.some(arg => arg.startsWith("@rodush/grait@"))) {
    const installedManifest = JSON.parse(readFileSync(join(dirname(state.runningCLI), "../package.json"), "utf8"));
    if (!args.includes("@rodush/grait@" + installedManifest.version)) process.exit(1);
    const prefixArg = args.find(arg => arg.startsWith("--prefix="));
    const prefixIndex = args.indexOf("--prefix");
    const prefix = prefixArg ? prefixArg.slice("--prefix=".length)
      : prefixIndex === -1 ? process.cwd() : args[prefixIndex + 1];
    const packageRoot = join(prefix, "node_modules", "@rodush", "grait");
    mkdirSync(join(packageRoot, "dist"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ ...installedManifest, graitSourceRevision: state.installedRevision }));
    writeFileSync(join(packageRoot, "dist/cli.mjs"), readFileSync(state.runningCLI));
  }
  process.stdout.write("Local tooling check completed\\n");
  process.exit(0);
}
if (command === "copilot") {
  if (args[0] === "--version") { process.stdout.write("GitHub Copilot CLI 1.0.107\\n"); process.exit(0); }
  if (args[0] === "login") { state.nativeLoginCount = (state.nativeLoginCount || 0) + 1; writeFileSync(statePath, JSON.stringify(state)); process.exit(0); }
  if (args.includes("--interactive")) { process.stdout.write("Synthetic interactive Copilot session\\n"); process.exit(0); }
  process.stderr.write("Unsupported Copilot command in fake native session\\n"); process.exit(2);
}
if (["codex", "claude"].includes(command)) {
  if ((command === "codex" && args[0] === "login" && args.length === 1) || (command === "claude" && args[1] === "login")) {
    state.nativeLoginCount = (state.nativeLoginCount || 0) + 1;
    if (state.afterLoginStatus) { state.nativeStatus = state.afterLoginStatus; state.nativeStatusCode = 0; }
    writeFileSync(statePath, JSON.stringify(state));
    process.exit(0);
  }
  const status = state.nativeStatus || (command === "codex" ? "Logged in using ChatGPT" : JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiKeySource: null }));
  process.stdout.write(status + "\\n"); process.exit(state.nativeStatusCode || 0);
}
if (args[0] === "--version") process.stdout.write("gh version 2.80.0\\n");
else if (args[0] === "auth" && args[1] === "token") process.stdout.write("synthetic-setup-token\\n");
else if (args[0] === "auth") process.exit(0);
else if (args[0] === "api" && args[1] === "user") process.stdout.write(JSON.stringify(state.actor));
else if (args[0] === "repo" && args[1] === "view") process.stdout.write(JSON.stringify({ ...state.repository, nameWithOwner: state.repository.full_name, owner: state.repository.owner, viewerPermission: state.repository.permissions.admin ? "ADMIN" : "WRITE", isFork: state.repository.fork, parent: state.repository.parent }));
else if (args[0] === "aw" && args[1] === "version") process.stdout.write("gh aw version v1.2.2\\n");
else if (args[0] === "extension" && args[1] === "list") process.stdout.write(JSON.stringify([{ name: "gh-aw", version: "v1.2.2" }]));
else if (args[0] === "secret" && args[1] === "list") process.stdout.write(JSON.stringify(state.secrets || []));
else if (args[0] === "variable" && args[1] === "list") process.stdout.write(JSON.stringify(state.variables));
else { process.stderr.write("Unexpected external command in local setup test\\n"); process.exit(2); }
`;

/**
 * Fake Git. Calls the fixture intercepts (fetch, clone, push) go to the Node stub, which can
 * refuse or redirect them; every other call is logged and handed to the real Git without
 * starting a Node process.
 */
const gitStub = `#!/usr/bin/env bash
for argument in "$@"; do
  case "$argument" in
    fetch|clone|push) exec "\${0%/*}/${GIT_INTERCEPT_COMMAND}" "$@" ;;
  esac
done
escape() {
  REPLY=\${1//\\\\/\\\\\\\\}
  REPLY=\${REPLY//\\"/\\\\\\"}
  REPLY=\${REPLY//$'\\n'/\\\\n}
  REPLY=\${REPLY//$'\\t'/\\\\t}
  REPLY=\${REPLY//$'\\r'/\\\\r}
}
quoted=""
for argument in "$@"; do
  escape "$argument"
  quoted="$quoted\${quoted:+,}\\"$REPLY\\""
done
identity=human
[ "$GH_TOKEN" = "${WRITER_INSTALLATION_TOKEN}" ] && identity=writer
credentials=""
for name in ${CREDENTIAL_NAMES.join(" ")}; do
  [ -n "\${!name}" ] && credentials="$credentials\${credentials:+,}\\"$name\\""
done
escape "$(pwd -P)"
printf '{"command":"git","args":[%s],"cwd":"%s","identity":"%s","credentialNames":[%s]}\\n' "$quoted" "$REPLY" "$identity" "$credentials" >> "$GRAIT_SETUP_FIXTURE_STATE${COMMAND_LOG_SUFFIX}"
exec "$GRAIT_FIXTURE_REAL_GIT" "$@"
`;
