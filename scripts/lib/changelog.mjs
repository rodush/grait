/**
 * Adopter-facing changelog of the GRAIT source repository: rendering of per-version entries from
 * structured change notes, and the entry checks that the release gate applies.
 */
import { compareVersions } from "./freshness.mjs";
import { PACKAGE_NAME, SOURCE_DEFAULT_BRANCH } from "./constants.mjs";

/** Repository-relative changelog file. */
export const CHANGELOG_FILE = "docs/changelog.md";

const NPM_PACKAGE_PAGE = `https://www.npmjs.com/package/${PACKAGE_NAME}/v`;
const NOTE_AUDIENCES = Object.freeze({ ADOPTER: "adopter", INTERNAL: "internal" });
const NO_ADOPTER_CHANGES =
  "There are no adopter-facing changes in this version, and no action is needed.";
/** Matches the start of each second-level section. */
const SECTION_START = /^(?=## )/m;
const VERSION_HEADING = /^## (\d+\.\d+\.\d+)[ \t]*\r?(?:\n|$)/;

/**
 * Splits a changelog into its preamble and second-level sections, preserving every byte.
 * @param {string} changelog - Changelog text.
 * @returns {{text: string, version: string|null, body: string}[]} Parts in file order; the
 *   version is null for the preamble and for sections not headed by a version.
 */
function parseSections(changelog) {
  return changelog.split(SECTION_START).map((text) => {
    const heading = VERSION_HEADING.exec(text);
    return {
      text,
      version: heading?.[1] ?? null,
      body: heading ? text.slice(heading[0].length) : text,
    };
  });
}

/**
 * Validates one text field of a change note.
 * @param {*} value - Field value.
 * @param {string} description - Field description for the error.
 * @returns {void} Throws unless the value is a non-empty single line.
 */
function requireLine(value, description) {
  if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value))
    throw new Error(`${description} must be a non-empty single-line string`);
}

/**
 * Validates structured change notes.
 * @param {*} notes - Parsed notes file.
 * @returns {void} Throws on the first invalid note.
 */
function validateNotes(notes) {
  if (!Array.isArray(notes) || !notes.length)
    throw new Error("Change notes must be a non-empty JSON array");
  for (const [index, note] of notes.entries()) {
    const label = `Change note ${index + 1}`;
    if (!Object.values(NOTE_AUDIENCES).includes(note?.audience))
      throw new Error(
        `${label} has an unknown audience; use ${Object.values(NOTE_AUDIENCES).join(" or ")}`,
      );
    requireLine(note.summary, `${label} summary`);
    if (note.action !== undefined) requireLine(note.action, `${label} action`);
  }
}

/**
 * Renders the changelog section of one version.
 * @param {string} version - Package version.
 * @param {object[]} notes - Validated change notes.
 * @returns {string} Section text ending in one newline.
 */
function renderSection(version, notes) {
  const items = notes
    .filter((note) => note.audience === NOTE_AUDIENCES.ADOPTER)
    .map(({ summary, action }) => `- ${summary}${action ? `\n  - Action: ${action}` : ""}`);
  return `## ${version}

[${PACKAGE_NAME} ${version} on npm](${NPM_PACKAGE_PAGE}/${version})

${items.length ? items.join("\n") : NO_ADOPTER_CHANGES}
`;
}

/**
 * Adds or replaces the entry of one version, keeping versions newest first and leaving other
 * sections unchanged.
 * @param {string} changelog - Current changelog text.
 * @param {string} version - Package version of the entry.
 * @param {*} notes - Structured change notes, validated here.
 * @returns {string} Updated changelog text.
 */
export function withChangelogEntry(changelog, version, notes) {
  validateNotes(notes);
  const sections = parseSections(changelog);
  const matching = sections.filter((section) => section.version === version);
  if (matching.length > 1)
    throw new Error(`${CHANGELOG_FILE} has ${matching.length} entries for ${version}; keep one`);
  let index = sections.indexOf(matching[0]);
  if (index < 0) {
    index = sections.findIndex(
      (section) => section.version && compareVersions(section.version, version) < 0,
    );
    if (index < 0) index = sections.length;
    sections.splice(index, 0, null);
  }
  const before = sections
    .slice(0, index)
    .map((section) => section.text)
    .join("");
  const after = sections
    .slice(index + 1)
    .map((section) => section.text)
    .join("");
  const separator = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  return `${before}${separator}${renderSection(version, notes)}${after ? `\n${after}` : ""}`;
}

/**
 * Checks the changelog of a candidate against the default branch.
 * @param {object} options - Comparison inputs.
 * @param {string} options.changelog - Candidate changelog text; empty when absent.
 * @param {string} options.mainChangelog - Default branch changelog text; empty when absent.
 * @param {string} options.version - Candidate package version.
 * @param {boolean} options.bumped - Whether the candidate version is higher than the default branch's.
 * @returns {string[]} Failure messages; empty when the changelog is consistent.
 */
export function changelogFailures({ changelog, mainChangelog, version, bumped }) {
  const entries = parseSections(changelog).filter((section) => section.version);
  const versions = entries.map((entry) => entry.version);
  const unique = [...new Set(versions)];
  const failures = unique
    .filter((entry) => versions.indexOf(entry) !== versions.lastIndexOf(entry))
    .map((entry) => `${CHANGELOG_FILE} has more than one entry for ${entry}; keep one`);
  if (bumped) {
    if (!entries.some((entry) => entry.version === version && entry.body.trim()))
      failures.push(
        `${CHANGELOG_FILE} has no non-empty entry for ${version}. Add the changelog entry; see docs/grait-development.md`,
      );
  } else {
    const published = new Set(parseSections(mainChangelog).map((section) => section.version));
    for (const entry of unique.filter((entry) => !published.has(entry)))
      failures.push(
        `${CHANGELOG_FILE} adds an entry for ${entry} without a package version bump; ${SOURCE_DEFAULT_BRANCH} has no changelog entry for it. See docs/grait-development.md`,
      );
  }
  return failures;
}
