import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Checks whether this module is being run as the CLI entry point. */
export function isEntrypoint(url) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(url);
  } catch {
    return false;
  }
}
