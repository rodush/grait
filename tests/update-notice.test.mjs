import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";

// A missing module or export must surface as an assertion failure, not as an import error.
const updateNoticeModule = await import("../scripts/lib/update-notice.mjs").catch(() => ({}));
const updateNotice = (options) => {
  assert.equal(
    typeof updateNoticeModule.updateNotice,
    "function",
    "scripts/lib/update-notice.mjs exports updateNotice",
  );
  return updateNoticeModule.updateNotice(options);
};

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const registryUrl = "https://registry.npmjs.org/@rodush%2fgrait";
const hour = 60 * 60 * 1000;
const startTime = Date.UTC(2026, 0, 1);
const globalUpdate = (version) => `npm install --global --ignore-scripts @rodush/grait@${version}`;

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-update-notice-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Builds a registry stub that records each request and answers with the given dist-tags. */
function registry(latest, { respond } = {}) {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if (respond) return respond();
    return new Response(JSON.stringify({ name: "@rodush/grait", "dist-tags": { latest } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, requests };
}

/** Interactive, opted-in defaults with an isolated cache and an unpinned working directory. */
async function interactive(t, overrides = {}) {
  const directory = await scratch(t);
  const cwd = join(directory, "work");
  await mkdir(cwd);
  return {
    version: "0.11.0",
    cwd,
    env: { HOME: join(directory, "home"), XDG_CACHE_HOME: join(directory, "cache") },
    stdoutIsTTY: true,
    stderrIsTTY: true,
    now: () => startTime,
    ...overrides,
  };
}

test("an interactive terminal is told about a newer stable release with both versions and the global update command", async (t) => {
  const { fetch, requests } = registry("0.12.0");
  const notice = await updateNotice({ ...(await interactive(t)), fetch });
  assert.equal(typeof notice, "string", "a notice is returned");
  assert.match(notice, /GRAIT/);
  assert.ok(notice.includes("0.12.0"), "names the available version");
  assert.ok(notice.includes("0.11.0"), "names the running version");
  assert.ok(notice.includes(globalUpdate("0.12.0")), "suggests the global update command");
  assert.ok(!notice.includes("grait upgrade"), "an unpinned context gets no project upgrade");
  assert.equal(requests.length, 1);
});

test("versions are compared numerically", async (t) => {
  const { fetch } = registry("0.10.0");
  const notice = await updateNotice({ ...(await interactive(t)), version: "0.9.0", fetch });
  assert.equal(typeof notice, "string", "0.10.0 is newer than 0.9.0");
  assert.ok(notice.includes(globalUpdate("0.10.0")));
});

test("the registry request is an anonymous read of the public package document", async (t) => {
  const { fetch, requests } = registry("0.12.0");
  await updateNotice({ ...(await interactive(t)), fetch });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, registryUrl);
  const options = requests[0].options || {};
  assert.ok(!options.body, "no request body");
  assert.ok(!options.method || options.method.toUpperCase() === "GET", "a GET request");
  const headers = new Headers(options.headers || {});
  for (const name of ["authorization", "cookie"])
    assert.ok(!headers.has(name), `no ${name} header`);
});

test("no notice when the running version is equal or newer", async (t) => {
  for (const [running, latest] of [
    ["0.12.0", "0.12.0"],
    ["0.13.0", "0.12.0"],
    ["1.0.0", "0.99.0"],
  ]) {
    const { fetch } = registry(latest);
    const notice = await updateNotice({ ...(await interactive(t)), version: running, fetch });
    assert.equal(notice, null, `running ${running}, latest ${latest}`);
  }
});

test("prerelease latest tags are ignored", async (t) => {
  const { fetch } = registry("0.12.0-rc.1");
  assert.equal(await updateNotice({ ...(await interactive(t)), fetch }), null);
});

test("no notice and no registry request without an interactive stdout and stderr", async (t) => {
  for (const tty of [
    { stdoutIsTTY: false, stderrIsTTY: true },
    { stdoutIsTTY: true, stderrIsTTY: false },
    { stdoutIsTTY: false, stderrIsTTY: false },
  ]) {
    const { fetch, requests } = registry("0.12.0");
    const options = { ...(await interactive(t)), ...tty, fetch };
    assert.equal(await updateNotice(options), null, JSON.stringify(tty));
    assert.equal(requests.length, 0, `no request for ${JSON.stringify(tty)}`);
  }
});

test("no notice and no registry request when CI is set", async (t) => {
  for (const value of ["true", "1"]) {
    const { fetch, requests } = registry("0.12.0");
    const base = await interactive(t);
    const options = { ...base, env: { ...base.env, CI: value }, fetch };
    assert.equal(await updateNotice(options), null, `CI=${value}`);
    assert.equal(requests.length, 0, `no request for CI=${value}`);
  }
});

test("no notice and no registry request when opted out", async (t) => {
  const { fetch, requests } = registry("0.12.0");
  const base = await interactive(t);
  const options = { ...base, env: { ...base.env, GRAIT_NO_UPDATE_NOTIFIER: "1" }, fetch };
  assert.equal(await updateNotice(options), null);
  assert.equal(requests.length, 0);
});

test("registry failures are silent and produce no notice", async (t) => {
  const failures = {
    offline: () => Promise.reject(new TypeError("fetch failed")),
    "HTTP error": () => new Response("{}", { status: 500 }),
    "not found": () => new Response("{}", { status: 404 }),
    "malformed JSON": () => new Response("<html>not json", { status: 200 }),
    "missing dist-tags": () => new Response(JSON.stringify({ name: "@rodush/grait" })),
    "non-version latest": () => new Response(JSON.stringify({ "dist-tags": { latest: 42 } })),
  };
  for (const [name, respond] of Object.entries(failures)) {
    const { fetch } = registry(undefined, { respond });
    let notice;
    await assert.doesNotReject(async () => {
      notice = await updateNotice({ ...(await interactive(t)), fetch });
    }, name);
    assert.equal(notice, null, name);
  }
});

test("a registry that does not answer is abandoned after a short timeout", async (t) => {
  // Settles only when aborted, so both an abort signal and a race satisfy the timeout.
  const fetch = (url, options) =>
    new Promise((resolve, reject) =>
      options?.signal?.addEventListener("abort", () => reject(options.signal.reason)),
    );
  const started = performance.now();
  let notice;
  await assert.doesNotReject(async () => {
    notice = await updateNotice({ ...(await interactive(t)), fetch });
  });
  const elapsed = performance.now() - started;
  assert.equal(notice, null);
  assert.ok(elapsed < 2500, `gave up after ${Math.round(elapsed)} ms`);
});

test("an unwritable cache is silent and does not fail", async (t) => {
  const base = await interactive(t);
  const blocked = join(base.cwd, "not-a-directory");
  await writeFile(blocked, "occupied\n");
  const { fetch } = registry("0.12.0");
  let notice;
  await assert.doesNotReject(async () => {
    notice = await updateNotice({ ...base, env: { ...base.env, XDG_CACHE_HOME: blocked }, fetch });
  });
  assert.ok(notice === null || notice.includes("0.12.0"), "either no notice or a correct one");
});

test("at most one registry request per 24 hours per user", async (t) => {
  const base = await interactive(t);
  const first = registry("0.12.0");
  const firstNotice = await updateNotice({ ...base, fetch: first.fetch });
  assert.ok(firstNotice?.includes("0.12.0"));
  assert.equal(first.requests.length, 1);

  const cached = registry("0.13.0");
  for (const elapsed of [1 * hour, 23 * hour]) {
    const notice = await updateNotice({
      ...base,
      now: () => startTime + elapsed,
      fetch: cached.fetch,
    });
    assert.ok(
      notice?.includes("0.12.0"),
      `the cached release is reported after ${elapsed / hour}h`,
    );
  }
  assert.equal(cached.requests.length, 0, "no request within 24 hours");

  const expired = registry("0.13.0");
  const refreshed = await updateNotice({
    ...base,
    now: () => startTime + 25 * hour,
    fetch: expired.fetch,
  });
  assert.equal(expired.requests.length, 1, "a request after 24 hours");
  assert.ok(refreshed?.includes("0.13.0"), "the refreshed release is reported");
});

test("the cache is shared across working directories of the same user", async (t) => {
  const base = await interactive(t);
  const first = registry("0.12.0");
  await updateNotice({ ...base, fetch: first.fetch });
  const elsewhere = join(base.cwd, "..", "other");
  await mkdir(elsewhere);
  const second = registry("0.12.0");
  const notice = await updateNotice({
    ...base,
    cwd: elsewhere,
    now: () => startTime + hour,
    fetch: second.fetch,
  });
  assert.equal(second.requests.length, 0);
  assert.ok(notice?.includes("0.12.0"));
});

test("the cache lives under XDG_CACHE_HOME, or ~/.cache without it", async (t) => {
  const base = await interactive(t);
  await updateNotice({ ...base, fetch: registry("0.12.0").fetch });
  assert.ok(existsSync(join(base.env.XDG_CACHE_HOME, "grait")), "XDG_CACHE_HOME/grait");
  assert.ok((await readdir(join(base.env.XDG_CACHE_HOME, "grait"))).length > 0);

  const home = (await interactive(t)).env.HOME;
  await mkdir(home, { recursive: true });
  await updateNotice({ ...base, env: { HOME: home }, fetch: registry("0.12.0").fetch });
  assert.ok(existsSync(join(home, ".cache", "grait")), "~/.cache/grait");
  assert.ok((await readdir(join(home, ".cache", "grait"))).length > 0);
});

test("a repository pinned by .grait/installation.json gets the project upgrade flow", async (t) => {
  const base = await interactive(t);
  await mkdir(join(base.cwd, ".grait"));
  await writeFile(
    join(base.cwd, ".grait", "installation.json"),
    `${JSON.stringify({ version: "0.11.0", revision: "a".repeat(40) })}\n`,
  );
  const notice = await updateNotice({ ...base, fetch: registry("0.12.0").fetch });
  assert.equal(typeof notice, "string");
  assert.ok(notice.includes("0.12.0") && notice.includes("0.11.0"), "names both versions");
  assert.ok(notice.includes("@rodush/grait@0.12.0"), "installs the new release");
  assert.match(notice, /\bgrait upgrade\b/, "runs the project upgrade");
});

test("the CLI keeps stdout and the exit code identical with and without the notice", async (t) => {
  const cli = await ensureBuiltCLI();
  const { version } = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8"));
  const directory = await scratch(t);
  const preload = join(directory, "interactive-registry.mjs");
  // Simulates an interactive terminal and a registry with a far newer release.
  await writeFile(
    preload,
    `process.stdout.isTTY = true;
process.stderr.isTTY = true;
globalThis.fetch = async () => new Response(JSON.stringify({ "dist-tags": { latest: "999.0.0" } }), {
  status: 200,
  headers: { "content-type": "application/json" },
});
`,
  );
  const work = join(directory, "work");
  await mkdir(work);
  const env = { ...process.env, HOME: join(directory, "home") };
  delete env.CI;
  delete env.GRAIT_NO_UPDATE_NOTIFIER;
  const run = (extra, cache) =>
    spawnSync(process.execPath, ["--import", preload, cli, "--version"], {
      cwd: work,
      env: { ...env, XDG_CACHE_HOME: join(directory, cache), ...extra },
      encoding: "utf8",
      timeout: 20_000,
    });
  const shown = run({}, "cache-shown");
  const hidden = run({ GRAIT_NO_UPDATE_NOTIFIER: "1" }, "cache-hidden");
  assert.equal(shown.stdout, hidden.stdout, "stdout is identical");
  assert.equal(shown.status, hidden.status, "exit code is identical");
  assert.equal(shown.status, 0);
  assert.equal(shown.stdout.trim(), version);
  assert.ok(shown.stderr.includes("999.0.0"), "the notice is on stderr");
  assert.ok(shown.stderr.includes(version), "the notice names the running version");
  assert.ok(!hidden.stderr.includes("999.0.0"), "the opt-out hides the notice");
});

test("the update notice and its opt-out are documented", async () => {
  const pages = [join(sourceRoot, "README.md")];
  for (const name of await readdir(join(sourceRoot, "docs")))
    if (name.endsWith(".md")) pages.push(join(sourceRoot, "docs", name));
  const text = (await Promise.all(pages.map((page) => readFile(page, "utf8")))).join("\n");
  assert.ok(text.includes("GRAIT_NO_UPDATE_NOTIFIER"), "the opt-out variable is documented");
  assert.match(text, /update notice|update notifier/i, "the update notice is documented");
});

/** Resolves the registry document URL helper, failing as an assertion when it is not exported. */
function registryDocumentUrl(packageName) {
  assert.equal(
    typeof updateNoticeModule.registryDocumentUrl,
    "function",
    "scripts/lib/update-notice.mjs exports registryDocumentUrl",
  );
  return updateNoticeModule.registryDocumentUrl(packageName);
}

test("the registry document URL encodes the scope separator of the published package", () => {
  assert.equal(registryDocumentUrl("@rodush/grait"), registryUrl);
});

test("the registry document URL encodes every slash in a package name", () => {
  assert.equal(registryDocumentUrl("@scope/a/b"), "https://registry.npmjs.org/@scope%2fa%2fb");
});

test("the update notice queries the registry document URL of the published package", () => {
  assert.equal(updateNoticeModule.UPDATE_NOTICE_REGISTRY_URL, registryDocumentUrl("@rodush/grait"));
});
