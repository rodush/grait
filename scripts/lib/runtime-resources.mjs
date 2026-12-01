import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const bundledRuntime = typeof GRAIT_BUNDLED === "boolean" && GRAIT_BUNDLED;
export const runtimeFile = fileURLToPath(import.meta.url);
export const runtimeDirectory = bundledRuntime
  ? fileURLToPath(new URL("./", import.meta.url))
  : fileURLToPath(new URL("../../", import.meta.url));

/**
 * Loads a packaged resource from the installed GRAIT distribution.
 * @param {string} path Resource path relative to the runtime directory.
 * @returns {string} Absolute path to the packaged resource.
 */
export function packageResource(path) {
  return join(runtimeDirectory, path);
}
