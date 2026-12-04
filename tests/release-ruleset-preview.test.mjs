import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

test("bootstrap preview identifies the release ruleset and limits tag immutability to writers without bypass", () => {
  const output = execFileSync(
    process.execPath,
    ["scripts/bootstrap.mjs", "--repo", "acme/service"],
    {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
    },
  );

  const protections = output.split("\n").find((line) => /Release tag protections/i.test(line));
  assert.ok(protections, "The preview should name the consolidated ruleset");
  assert.match(protections, /immutab/i);
  assert.match(protections, /bypass/i);
  assert.match(protections, /\b(?:except|outside|without|unless|only|other|non)\b/i);
});
