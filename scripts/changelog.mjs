/**
 * Writes the changelog entry for the package version of this source checkout from a JSON file
 * of change notes. Run from the checkout root: `node scripts/changelog.mjs <notes.json>`.
 */
import { readFile, writeFile } from "node:fs/promises";
import { CHANGELOG_FILE, withChangelogEntry } from "./lib/changelog.mjs";
import { compareVersions } from "./lib/freshness.mjs";
import { defaultBranchVersion } from "./lib/release-gate.mjs";
import { SOURCE_DEFAULT_BRANCH } from "./lib/constants.mjs";

const USAGE = "Usage: node scripts/changelog.mjs <notes.json>";

/**
 * Renders the entry of the bumped package version into the changelog.
 * @param {string[]} args - Command-line arguments: the notes file only.
 * @returns {Promise<void>} Writes nothing when the version equals the default branch's.
 */
async function main(args) {
  if (args.length !== 1)
    throw new Error(`${USAGE}\nThe version is read from package.json and cannot be passed.`);
  const notes = JSON.parse(await readFile(args[0], "utf8"));
  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  const released = await defaultBranchVersion(process.cwd());
  if (version === released) {
    console.log(
      `Package version ${version} equals the one on ${SOURCE_DEFAULT_BRANCH}; no changelog entry written.`,
    );
    return;
  }
  if (!(compareVersions(version, released) > 0))
    throw new Error(
      `Package version ${version} is not higher than ${released} on ${SOURCE_DEFAULT_BRANCH}`,
    );
  const changelog = await readFile(CHANGELOG_FILE, "utf8");
  await writeFile(CHANGELOG_FILE, withChangelogEntry(changelog, version, notes));
  console.log(`Wrote the ${version} entry to ${CHANGELOG_FILE}.`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
