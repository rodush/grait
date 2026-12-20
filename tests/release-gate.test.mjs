/**
 * Acceptance tests for the release gate reached through `npm run check`. Each case copies this
 * checkout into a disposable Git history: an older version, then the released version on main.
 */
import test from "node:test";
import {
  adopterRepository,
  assertBumpRequired,
  assertIncreaseRequired,
  assertMinimumLowered,
  assertMinimumRequired,
  assertPassed,
  assertStillGated,
  createReleaseGateFixture,
  minimumNinth,
  minimumTenth,
  sourceRepository,
} from "./helpers/release-gate.mjs";

const cases = [
  ["passes for a candidate identical to the release", {}, assertPassed],
  ["passes for a docs-only chore without a bump", { candidate: ["docs"] }, assertPassed],
  ["fails when the bundle changes without a bump", { candidate: ["bundle"] }, assertBumpRequired],
  [
    "passes when the bundle changes with a bump",
    { candidate: ["bundle"], bumped: true },
    assertPassed,
  ],
  [
    "fails when delivered policy changes without a bump",
    { candidate: ["sharedPolicy"] },
    assertBumpRequired,
  ],
  [
    "fails when a shipped skill changes without a bump",
    { candidate: ["skill"] },
    assertBumpRequired,
  ],
  [
    "passes when a shipped skill changes with a bump",
    { candidate: ["skill"], bumped: true },
    assertPassed,
  ],
  [
    "fails when shipped agent definitions change without a bump",
    { candidate: ["agentDefinitions"] },
    assertBumpRequired,
  ],
  [
    "fails when only generated harness adapters change without a bump",
    { candidate: ["generatedAdapters"] },
    assertBumpRequired,
  ],
  [
    "compares with the release rather than the latest main commit",
    { merged: ["skill"], candidate: ["docs"] },
    assertBumpRequired,
  ],
  [
    "fails in a depth-1 checkout when a shipped skill changes without a bump",
    { candidate: ["skill"], shallow: true },
    assertBumpRequired,
  ],
  [
    "passes in a depth-1 checkout for a docs-only chore after merges without a release",
    { merged: ["docs"], shallow: true },
    assertPassed,
  ],
  [
    "passes in a depth-1 checkout when the bundle changes with a bump",
    { candidate: ["bundle"], bumped: true, shallow: true },
    assertPassed,
  ],
  [
    "is scoped to rodush/grait",
    { candidate: ["skill"], repository: adopterRepository },
    assertPassed,
  ],
  [
    "[version-must-increase] fails for a lower version main never had",
    { candidate: ["skill"], version: () => "0.12.3" },
    assertIncreaseRequired,
  ],
  [
    "[version-must-increase] fails for a lower version main never had without other changes",
    { version: () => "0.12.3" },
    assertIncreaseRequired,
  ],
  [
    "[version-must-increase] fails in a depth-1 checkout for a lower version main never had",
    { candidate: ["skill"], version: () => "0.12.3", shallow: true },
    assertIncreaseRequired,
  ],
  [
    "[version-must-increase] fails for a prerelease of the version at the main tip",
    { candidate: ["bundle"], version: (major, released) => `${released}-1` },
    assertIncreaseRequired,
  ],
  [
    "[version-must-increase] compares version parts numerically",
    { candidate: ["skill"], version: () => "0.9.999" },
    assertIncreaseRequired,
  ],
  [
    "passes for a patch bump above the version on main",
    {
      candidate: ["skill"],
      version: (major, released) => released.replace(/\d+$/, (patch) => Number(patch) + 1),
    },
    assertPassed,
  ],
  [
    "passes for a minor bump above the version on main",
    {
      candidate: ["skill"],
      version: (major, released) => `${major}.${Number(released.split(".")[1]) + 1}.0`,
    },
    assertPassed,
  ],
  [
    "passes on the main tip after a bump merged",
    { merged: ["skill"], mainVersion: (major) => `${major + 1}.0.0`, branch: "main" },
    assertPassed,
  ],
  [
    "passes on a depth-1 checkout of the main tip after a bump merged",
    {
      merged: ["skill"],
      mainVersion: (major) => `${major + 1}.0.0`,
      branch: "main",
      shallow: true,
    },
    assertPassed,
  ],
  [
    "fails when the candidate has no minimum CLI version",
    { candidate: ["missingMinimum"], bumped: true },
    assertMinimumRequired,
  ],
  [
    "fails when the candidate's minimum CLI version is malformed",
    { candidate: ["malformedMinimum"], bumped: true },
    assertMinimumRequired,
  ],
  [
    "fails when the candidate's minimum CLI version is above its package version",
    { candidate: ["minimumAboveVersion"], bumped: true },
    assertMinimumRequired,
  ],
  [
    "does not require a minimum CLI version outside rodush/grait",
    { candidate: ["missingMinimum"], repository: adopterRepository },
    assertPassed,
  ],
  [
    "fails when the candidate's minimum CLI version is numerically lower than main's",
    { mainMinimum: minimumTenth, candidateMinimum: minimumNinth },
    assertMinimumLowered,
  ],
  [
    "fails when a bumped candidate lowers the minimum CLI version below main's",
    { mainMinimum: minimumTenth, candidateMinimum: minimumNinth, bumped: true },
    assertMinimumLowered,
  ],
  [
    "passes when the candidate keeps main's minimum CLI version",
    { mainMinimum: minimumTenth, candidateMinimum: minimumTenth },
    assertPassed,
  ],
  [
    "passes when the candidate raises the minimum CLI version above main's",
    { mainMinimum: minimumNinth, candidateMinimum: minimumTenth },
    assertPassed,
  ],
  [
    "passes when main has no minimum CLI version yet",
    { mainMinimum: null, candidateMinimum: minimumNinth },
    assertPassed,
  ],
  [
    "does not compare the minimum CLI version with main's outside rodush/grait",
    {
      mainMinimum: minimumTenth,
      candidateMinimum: minimumNinth,
      repository: adopterRepository,
    },
    assertPassed,
  ],
  [
    "[candidate-controlled-scope] stays on when the candidate changes controllerRepository",
    { candidate: ["skill", "controllerRepository"] },
    assertStillGated,
  ],
  [
    "[candidate-controlled-scope] stays on when the candidate changes the package name",
    { candidate: ["skill", "packageName"] },
    assertStillGated,
  ],
  [
    "[candidate-controlled-scope] stays on when Actions identifies rodush/grait",
    {
      candidate: ["skill", "controllerRepository"],
      origin: "https://git.example.test/mirror.git",
      actionsRepository: sourceRepository,
    },
    assertStillGated,
  ],
  [
    "stays off in a repository created from the template before its setup runs",
    { candidate: ["skill"], origin: `https://github.com/${adopterRepository}.git` },
    assertPassed,
  ],
  [
    "stays off when Actions identifies another repository",
    {
      candidate: ["skill"],
      origin: `https://github.com/${adopterRepository}.git`,
      actionsRepository: adopterRepository,
    },
    assertPassed,
  ],
];

for (const [name, options, verify] of cases)
  test(`the release gate ${name}`, async (t) => verify(await createReleaseGateFixture(t, options)));
