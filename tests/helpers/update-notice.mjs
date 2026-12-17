import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A missing module or export must surface as an assertion failure, not as an import error.
const updateNoticeModule = await import("../../scripts/lib/update-notice.mjs").catch(() => ({}));

export const updateNotice = (options) => {
  assert.equal(
    typeof updateNoticeModule.updateNotice,
    "function",
    "scripts/lib/update-notice.mjs exports updateNotice",
  );
  return updateNoticeModule.updateNotice(options);
};

export const startTime = Date.UTC(2026, 0, 1);

export const globalUpdate = (version) =>
  `npm install --global --ignore-scripts @rodush/grait@${version}`;

export async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "grait-update-notice-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Builds a registry stub that records each request and answers with the given dist-tags. */
export function registry(latest, { respond } = {}) {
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
export async function interactive(t, overrides = {}) {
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

/** Resolves the registry document URL helper, failing as an assertion when it is not exported. */
export function registryDocumentUrl(packageName) {
  assert.equal(
    typeof updateNoticeModule.registryDocumentUrl,
    "function",
    "scripts/lib/update-notice.mjs exports registryDocumentUrl",
  );
  return updateNoticeModule.registryDocumentUrl(packageName);
}
