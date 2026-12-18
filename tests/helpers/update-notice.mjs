import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createScratchDirectory } from "./files.mjs";

export { updateNotice, registryDocumentUrl } from "../../scripts/lib/update-notice.mjs";

export const startTime = Date.UTC(2026, 0, 1);

export const formatGlobalUpdateCommand = (version) =>
  `npm install --global --ignore-scripts @rodush/grait@${version}`;

/** Builds a registry stub that records each request and answers with the given dist-tags. */
export function createRegistryStub(latest, { respond } = {}) {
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
export async function createInteractiveContext(t, overrides = {}) {
  const directory = await createScratchDirectory(t, "grait-update-notice-");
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
