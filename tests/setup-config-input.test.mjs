import test from "node:test";
import assert from "node:assert/strict";
import { rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  rules,
  args,
  createSetupConfigInputFixture,
  editConfig,
  assertNoSetupMutation,
} from "./helpers/setup-config-input.mjs";

for (const staging of ["unstaged", "staged", "mixed"]) {
  test(`setup includes ${staging} tracked config input in its configuration PR without an intermediate user commit`, async (t) => {
    const f = await createSetupConfigInputFixture(t);
    const before = f.git(["rev-parse", "HEAD"]);
    const intended = await editConfig(f, staging);
    const result = await f.run("setup.mjs", args);
    assert.equal(result.status, 0, "Tracked workflow configuration edits are intended setup input");
    const committed = JSON.parse(f.git(["show", "HEAD:workflow.config.json"]));
    assert.equal(committed.maxConcurrentWorkers, intended.maxConcurrentWorkers);
    assert.equal(committed.applicationMarker, intended.applicationMarker);
    assert.deepEqual(committed.projectSpecific, intended.projectSpecific);
    assert.equal(f.git(["rev-list", "--count", `${before}..HEAD`]), "1");
    assert.equal(f.git(["status", "--porcelain"]), "");
    const state = await f.state();
    assert.equal(state.pullRequests.length, 1);
    assert.equal(state.pullRequests[0].user.login, "grait-writer[bot]");
    assert.equal(state.createdProjects, 0);
    assert.ok(!state.calls.some(({ path }) => path.includes("app-manifests")));
  });
}

test("config input still requires the overall setup confirmation before provisioning", async (t) => {
  const f = await createSetupConfigInputFixture(t);
  await editConfig(f);
  const original = await f.read("workflow.config.json");
  const result = await f.run("setup.mjs", ["--repo", "acme/service", "--no-browser"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Interactive confirmation is required/);
  assert.equal(await f.read("workflow.config.json"), original);
  assertNoSetupMutation(await f.state());
});

test("config input and its staged snapshot remain intact on ordinary setup failure", async (t) => {
  const f = await createSetupConfigInputFixture(t, { nativeStatusCode: 1 });
  await editConfig(f, "mixed");
  const original = await f.read("workflow.config.json");
  const indexed = f.git(["show", ":workflow.config.json"]);
  const result = await f.run("setup.mjs", args);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /native subscription login is required/i);
  assert.equal(await f.read("workflow.config.json"), original);
  assert.equal(f.git(["show", ":workflow.config.json"]), indexed);
  assert.equal((await f.state()).pullRequests?.length || 0, 0);
});

test("config input survives a deliberate ruleset pause and resumes without a halfway commit", async (t) => {
  const f = await createSetupConfigInputFixture(t);
  await editConfig(f, "mixed");
  const original = await f.read("workflow.config.json");
  const indexed = f.git(["show", ":workflow.config.json"]);
  const injection = join(f.directory, ".git/deny-rulesets.mjs");
  await writeFile(
    injection,
    `
const fetch = globalThis.fetch;
globalThis.fetch = (url, options) => new URL(url).pathname === '/repos/acme/service/rulesets'
  ? Promise.resolve(Response.json({message: 'Rulesets unavailable'}, {status: 403}))
  : fetch(url, options);
`,
  );
  const env = {
    NODE_OPTIONS: `--import=${join(f.directory, "preload.mjs")} --import=${injection}`,
  };
  const paused = await f.run("setup.mjs", args, { env });
  assert.notEqual(paused.status, 0);
  assert.match(paused.output, /Ruleset configuration is pending/);
  assert.equal(await f.read("workflow.config.json"), original);
  assert.equal(f.git(["show", ":workflow.config.json"]), indexed);
  assert.equal((await f.state()).pullRequests?.length || 0, 0);
  const resumed = await f.run("setup.mjs", [...args, "--acknowledge-unenforced-rules"], { env });
  assert.equal(resumed.status, 0);
  const committed = JSON.parse(f.git(["show", "HEAD:workflow.config.json"]));
  assert.deepEqual(committed.projectSpecific, JSON.parse(original).projectSpecific);
  assert.equal((await f.state()).createdProjects, 0);
});

test("setup rejects unrelated staged unstaged and untracked paths before provisioning", async (t) => {
  for (const kind of ["staged", "unstaged", "untracked"]) {
    const f = await createSetupConfigInputFixture(t);
    await editConfig(f);
    const path = kind === "untracked" ? "unrelated notes\nwith newline.txt" : "preload.mjs";
    await writeFile(join(f.directory, path), "Unrelated user work\n");
    if (kind === "staged") f.git(["add", path]);
    const before = f.git(["status", "--porcelain"]);
    const original = await f.read("workflow.config.json");
    const result = await f.run("setup.mjs", args);
    assert.notEqual(result.status, 0);
    assert.equal(f.git(["status", "--porcelain"]), before);
    assert.equal(await f.read("workflow.config.json"), original);
    assertNoSetupMutation(await f.state());
  }
});

test("setup rejects deleted renamed symlinked or untracked config before provisioning", async (t) => {
  for (const kind of ["deleted", "renamed", "symlinked", "staged-symlink", "untracked"]) {
    const f = await createSetupConfigInputFixture(t);
    const path = join(f.directory, "workflow.config.json");
    if (kind === "deleted") await rm(path);
    if (kind === "renamed") await rename(path, join(f.directory, "renamed-config.json"));
    if (kind === "symlinked" || kind === "staged-symlink") {
      const target = join(f.directory, ".git/external-config.json");
      await writeFile(target, await f.read("workflow.config.json"));
      await rm(path);
      await symlink(target, path);
      if (kind === "staged-symlink") f.git(["add", "workflow.config.json"]);
    }
    if (kind === "untracked") f.git(["rm", "--cached", "workflow.config.json"]);
    const before = f.git(["status", "--porcelain"]);
    const result = await f.run("setup.mjs", args);
    assert.notEqual(result.status, 0);
    assert.equal(f.git(["status", "--porcelain"]), before);
    assertNoSetupMutation(await f.state());
  }
});
