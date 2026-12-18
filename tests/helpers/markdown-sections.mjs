/**
 * Finds the first Markdown section whose heading matches a pattern.
 * @param {string} markdown - Full Markdown document.
 * @param {RegExp} headingPattern - Pattern tested against each heading's text.
 * @returns {string|null} The heading and its body up to the next heading of the same or higher level, or null.
 */
export function extractMarkdownSection(markdown, headingPattern) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^#{1,6} /.test(line) && headingPattern.test(line));
  if (start === -1) return null;
  const level = /^#+/.exec(lines[start])[0].length;
  const end = lines.findIndex(
    (line, index) => index > start && /^#{1,6} /.test(line) && /^#+/.exec(line)[0].length <= level,
  );
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

/**
 * Finds the changelog entry that mentions a text and returns its version.
 * @param {string} changelog - Full changelog Markdown.
 * @param {string} text - Text the entry must contain.
 * @returns {{version: string, body: string}|null} The matching entry, or null when none mentions the text.
 */
export function findChangelogEntryMentioning(changelog, text) {
  for (const entry of changelog.split(/^## /m).slice(1)) {
    const version = /^\d+\.\d+\.\d+/.exec(entry)?.[0];
    if (version && entry.includes(text)) return { version, body: entry };
  }
  return null;
}

/**
 * Lists the sentences of a Markdown text that match a pattern.
 * @param {string} markdown - Text to search.
 * @param {RegExp} pattern - Pattern a sentence must match.
 * @returns {string[]} Matching sentences with line breaks collapsed.
 */
export function listSentencesMentioning(markdown, pattern) {
  return markdown
    .replace(/\s*\n\s*/g, " ")
    .split(/(?<=\.)\s+/)
    .filter((sentence) => pattern.test(sentence));
}
