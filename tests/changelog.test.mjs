/**
 * Acceptance tests for the adopter-facing changelog: the source-repository renderer and its
 * enforcement in `npm run check`. Each case copies this checkout into a disposable Git history.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  mainVersion,
  bumpedVersion,
  section,
  changelog,
  olderSection,
  mainSection,
  mainChangelog,
  notes,
  fixture,
  sectionsOf,
  renderEntry,
  assertRejected,
  readSource,
  markdownSection,
} from "./helpers/changelog.mjs";

const entry = section(bumpedVersion, "Adds a `--json` flag to the status command.");

test("changelog script renders a section headed by the package.json version", async (t) => {
  await renderEntry(t, notes.mixed);
});

test("changelog script links the section to that version's public npm page", async (t) => {
  const { body } = await renderEntry(t, notes.mixed);
  assert.ok(body.includes(`https://www.npmjs.com/package/@rodush/grait/v/${bumpedVersion}`));
});

test("changelog script includes adopter-facing summaries and required actions", async (t) => {
  const { body } = await renderEntry(t, notes.mixed);
  for (const { summary, action } of notes.mixed.filter((note) => note.audience === "adopter")) {
    assert.ok(body.includes(summary));
    if (action) assert.ok(body.includes(action));
  }
});

test("changelog script omits internal notes", async (t) => {
  const { text } = await renderEntry(t, notes.mixed);
  assert.ok(!text.includes(notes.internal[0].summary));
});

test("changelog script places the new version first and preserves earlier sections", async (t) => {
  const { text } = await renderEntry(t, notes.mixed);
  assert.equal(text.match(/^## (.+)$/m)?.[1], bumpedVersion);
  assert.ok(text.startsWith("# Changelog\n"), "the document title stays first");
  assert.ok(text.endsWith(`${mainSection}\n${olderSection}`), "earlier sections are unchanged");
});

test("changelog script states that an internal-only bump needs no action", async (t) => {
  const { body } = await renderEntry(t, notes.internal);
  assert.match(body, /no adopter-facing changes/i);
  assert.match(body, /no action (is )?(needed|required)/i);
  assert.ok(!body.includes(notes.internal[0].summary));
});

test("changelog script rerun with the same notes is byte-for-byte unchanged", async (t) => {
  const { checkout, text } = await renderEntry(t, notes.mixed);
  const rerun = await checkout.render(notes.mixed);
  assert.equal(rerun.status, 0, rerun.output);
  assert.equal(await checkout.read(), text);
});

test("changelog script rerun with corrected notes replaces that version's section", async (t) => {
  const { checkout } = await renderEntry(t, notes.mixed);
  const rerun = await checkout.render(notes.corrected);
  assert.equal(rerun.status, 0, rerun.output);
  const text = await checkout.read();
  const bodies = sectionsOf(text, bumpedVersion);
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes(notes.corrected[0].summary));
  for (const { summary } of notes.mixed) assert.ok(!text.includes(summary));
  assert.ok(text.endsWith(`${mainSection}\n${olderSection}`), "earlier sections are unchanged");
});

test("changelog script writes nothing when the version equals the one on main", async (t) => {
  const checkout = await fixture(t);
  const result = await checkout.render(notes.mixed);
  assert.equal(result.status, 0, result.output);
  assert.equal(await checkout.read(), mainChangelog);
});

test("changelog script does not take the version from an argument", async (t) => {
  const { checkout, text } = await renderEntry(t, notes.mixed);
  const result = await checkout.render(notes.mixed, "9.9.9");
  assert.notEqual(result.status, 0, "an extra version argument is rejected");
  assert.equal(await checkout.read(), text);
});

for (const [name, input] of [
  ["an unknown audience", [{ audience: "everyone", summary: "Something changed." }]],
  ["an adopter note without a summary", [{ audience: "adopter" }]],
])
  test(`changelog script rejects ${name} without writing`, async (t) => {
    const { checkout, text } = await renderEntry(t, notes.mixed);
    const result = await checkout.render(input);
    assert.notEqual(result.status, 0, "invalid notes fail");
    assert.equal(await checkout.read(), text);
  });

const checkCases = [
  {
    name: "passes for a bump with one non-empty entry",
    version: bumpedVersion,
    contents: changelog(entry, mainSection, olderSection),
  },
  {
    name: "fails for a bump without an entry",
    version: bumpedVersion,
    contents: mainChangelog,
    rejects: bumpedVersion,
  },
  {
    name: "fails for a bump whose entry is empty",
    version: bumpedVersion,
    contents: changelog(`## ${bumpedVersion}\n`, mainSection, olderSection),
    rejects: bumpedVersion,
  },
  {
    name: "fails when the bumped version has two entries",
    version: bumpedVersion,
    contents: changelog(entry, entry, mainSection, olderSection),
    rejects: bumpedVersion,
  },
  {
    name: "fails when an earlier version has two entries",
    version: mainVersion,
    contents: changelog(mainSection, olderSection, olderSection),
    rejects: "1.2.0",
  },
  {
    name: "fails when a PR without a bump adds an entry for a future version",
    version: mainVersion,
    contents: changelog(entry, mainSection, olderSection),
    rejects: bumpedVersion,
  },
  {
    name: "fails when a PR without a bump backfills an entry main does not have",
    version: mainVersion,
    contents: changelog(mainSection, olderSection, section("1.1.0", "A backfilled release.")),
    rejects: "1.1.0",
  },
  {
    name: "passes without a bump when the changelog is unchanged",
    version: mainVersion,
    contents: mainChangelog,
  },
  {
    name: "passes without a bump when the prose of an existing entry is corrected",
    version: mainVersion,
    contents: changelog(
      section(mainVersion, "The current release fixed claim errors."),
      olderSection,
    ),
  },
];

for (const { name, version, contents, rejects } of checkCases)
  test(`the changelog check ${name}`, async (t) => {
    const checkout = await fixture(t, version);
    await checkout.write(contents);
    const result = checkout.check();
    if (rejects) assertRejected(result, rejects);
    else assert.equal(result.status, 0, result.output);
  });

test("the README, the upgrade guidance and the release procedure point to the changelog", async () => {
  assert.match(await readSource("README.md"), /\]\((?:\.\/)?docs\/changelog\.md[^)]*\)/);
  const installation = await readSource("docs/installation.md");
  const start = installation.search(/^## .*upgrad/im);
  assert.ok(start >= 0, "installation docs have an upgrade section");
  const rest = installation.slice(start + 3);
  const end = rest.search(/^## /m);
  assert.match(end < 0 ? rest : rest.slice(0, end), /\]\((?:\.\/)?changelog\.md[^)]*\)/);
  const development = await readSource("docs/grait-development.md");
  const procedure = markdownSection(development, /^### Decide and prepare a package release/);
  assert.match(procedure, /changelog/i);
});
