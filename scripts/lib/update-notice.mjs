import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readInstallationPin, runningCli, INSTALLATION_FILE } from "./freshness.mjs";
import { command } from "./setup-process.mjs";
import { publicNpm } from "./package-distribution.mjs";
import { PACKAGE_NAME } from "./constants.mjs";

export const UPDATE_NOTICE_OPT_OUT = "GRAIT_NO_UPDATE_NOTIFIER";
const PATH_SEPARATOR = "/";
const ENCODED_PATH_SEPARATOR = "%2f";

/**
 * Builds the npm registry metadata URL, encoding every path separator as the registry expects.
 * @param {string} packageName - Package name, optionally scoped.
 * @returns {string} Registry document URL.
 */
export function registryDocumentUrl(packageName) {
  return `${publicNpm}/${packageName.replaceAll(PATH_SEPARATOR, ENCODED_PATH_SEPARATOR)}`;
}

/** Registry metadata URL of the published package. */
export const UPDATE_NOTICE_REGISTRY_URL = registryDocumentUrl(PACKAGE_NAME);
export const UPDATE_NOTICE_TTL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_NOTICE_TIMEOUT_MS = 1000;

const OPT_OUT_VALUE = "1";
const CI_VARIABLE = "CI";
const CACHE_HOME_VARIABLE = "XDG_CACHE_HOME";
const HOME_VARIABLE = "HOME";
const DEFAULT_CACHE_DIRECTORY = ".cache";
const CACHE_DIRECTORY = "grait";
const CACHE_FILE = "update-notice.json";
const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const RUNNING_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

/**
 * Parses a version into numeric major, minor, and patch components.
 * @param {*} version - Candidate version.
 * @param {RegExp} pattern - Accepted version form.
 * @returns {number[]|null} Numeric components, or null when the version does not match.
 */
function versionParts(version, pattern) {
  const match = typeof version === "string" ? pattern.exec(version) : null;
  return match ? match.slice(1).map(Number) : null;
}

/**
 * Compares two numeric version tuples.
 * @param {number[]} left - First version.
 * @param {number[]} right - Second version.
 * @returns {boolean} True when the first version is newer.
 */
function isNewer(left, right) {
  for (let index = 0; index < left.length; index++)
    if (left[index] !== right[index]) return left[index] > right[index];
  return false;
}

/**
 * Locates the per-user cache file.
 * @param {object} env - Environment variables.
 * @returns {string} Absolute cache file path.
 */
function cacheFile(env) {
  const base =
    env[CACHE_HOME_VARIABLE] || join(env[HOME_VARIABLE] || homedir(), DEFAULT_CACHE_DIRECTORY);
  return join(base, CACHE_DIRECTORY, CACHE_FILE);
}

/**
 * Reads the cached lookup when it is still within the time-to-live.
 * @param {string} file - Cache file path.
 * @param {number} timestamp - Current epoch milliseconds.
 * @returns {Promise<{latest: string|null}|null>} Cached lookup, or null when absent or expired.
 */
async function readCache(file, timestamp) {
  try {
    const { checkedAt, latest } = JSON.parse(await readFile(file, "utf8"));
    const age = timestamp - checkedAt;
    return Number.isFinite(age) && age >= 0 && age < UPDATE_NOTICE_TTL_MS
      ? { latest: typeof latest === "string" ? latest : null }
      : null;
  } catch {
    return null;
  }
}

/**
 * Records a lookup, including failed ones, so the registry is asked at most once per TTL.
 * @param {string} file - Cache file path.
 * @param {number} checkedAt - Lookup epoch milliseconds.
 * @param {string|null} latest - Latest stable version, or null when unavailable.
 * @returns {Promise<void>} Resolves even when the cache cannot be written.
 */
async function writeCache(file, checkedAt, latest) {
  try {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, `${JSON.stringify({ checkedAt, latest })}\n`);
  } catch {
    // An unwritable cache only costs a repeated lookup; it must not affect the command.
  }
}

/**
 * Reads the latest stable version from the public registry, abandoning it after a timeout.
 * @param {function} fetchImpl - Fetch implementation.
 * @param {number} timeoutMs - Timeout in milliseconds.
 * @returns {Promise<string|null>} Latest stable version, or null on any failure.
 */
async function fetchLatest(fetchImpl, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
  });
  const lookup = (async () => {
    const response = await fetchImpl(UPDATE_NOTICE_REGISTRY_URL, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response?.ok) return null;
    const latest = (await response.json())?.["dist-tags"]?.latest;
    return versionParts(latest, STABLE_VERSION) ? latest : null;
  })().catch(() => null);
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds the notice text for the installation context.
 * @param {object} options - Versions and whether the repository pins GRAIT.
 * @returns {string} Notice text.
 */
function noticeText({ latest, version, pinned }) {
  const headline = `GRAIT ${latest} is available (running ${version}).`;
  const action = pinned
    ? `This repository pins GRAIT in ${INSTALLATION_FILE}: install ${PACKAGE_NAME}@${latest}, then run grait upgrade on an integration branch.`
    : `Update with: npm install --global --ignore-scripts ${PACKAGE_NAME}@${latest}`;
  return `${headline}\n${action}\nSet ${UPDATE_NOTICE_OPT_OUT}=${OPT_OUT_VALUE} to hide this update notice.`;
}

/**
 * Reports a newer stable GRAIT release to interactive users.
 * The update notice is advisory: every failure deliberately resolves to null so it never
 * changes a command's output or exit code (a documented exception to surfacing errors).
 * @param {object} [options] - Overrides for the running environment.
 * @param {string} [options.version] - Running CLI version.
 * @param {string} [options.cwd] - Directory whose installation pin selects the remedy.
 * @param {object} [options.env] - Environment variables.
 * @param {boolean} [options.stdoutIsTTY] - Whether stdout is interactive.
 * @param {boolean} [options.stderrIsTTY] - Whether stderr is interactive.
 * @param {function} [options.fetch] - Fetch implementation.
 * @param {function(): number} [options.now] - Clock in epoch milliseconds.
 * @param {number} [options.timeoutMs] - Registry timeout in milliseconds.
 * @returns {Promise<string|null>} Notice text, or null when no notice applies.
 */
export async function updateNotice({
  version,
  cwd = process.cwd(),
  env = process.env,
  stdoutIsTTY = process.stdout.isTTY,
  stderrIsTTY = process.stderr.isTTY,
  fetch: fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = UPDATE_NOTICE_TIMEOUT_MS,
} = {}) {
  try {
    if (
      !stdoutIsTTY ||
      !stderrIsTTY ||
      env[CI_VARIABLE] ||
      env[UPDATE_NOTICE_OPT_OUT] === OPT_OUT_VALUE
    )
      return null;
    const running = version ?? (await runningCli(command)).version;
    const runningParts = versionParts(running, RUNNING_VERSION);
    if (!runningParts) return null;
    const file = cacheFile(env);
    const timestamp = now();
    let latest = (await readCache(file, timestamp))?.latest;
    if (latest === undefined) {
      latest = await fetchLatest(fetchImpl, timeoutMs);
      await writeCache(file, timestamp, latest);
    }
    const latestParts = versionParts(latest, STABLE_VERSION);
    if (!latestParts || !isNewer(latestParts, runningParts)) return null;
    const pinned = Boolean(await readInstallationPin(cwd));
    return noticeText({ latest, version: running, pinned });
  } catch {
    // The update notice is optional advice; failures must never affect the command.
    return null;
  }
}
