import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { ensureBuiltCLI } from "./helpers/built-cli.mjs";
import {
  oldRevision,
  newRevision,
  oldVersion,
  workflowPath,
  applicationPath,
  agentInstructions,
  fetchedCliOutput,
  createInstalledFixture,
} from "./helpers/upgrade.mjs";

await ensureBuiltCLI();

const recordPath = ".grait/installation.json";
test("an unpinned upgrade previews the verified Git package revision without writing", async (t) => {
  const f = await createInstalledFixture(t);
  const before = await f.snapshot();
  const preview = f.run("upgrade", "--plan");
  assert.equal(preview.status, 0);
  assert.ok(preview.output.includes(oldRevision));
  assert.ok(preview.output.includes(newRevision));
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(await f.npmRequest(), null);
});

test("an unpinned registry upgrade uses the verified release and requires confirmation", async (t) => {
  const f = await createInstalledFixture(t, { registry: { publishedRevision: newRevision } });
  const before = await f.snapshot();
  const version = f.run("--version").output.trim();
  assert.equal(f.upgrade("--plan").status, 0, "The explicit pin verifies against the same release");
  const preview = f.run("upgrade", "--plan");
  assert.equal(preview.status, 0);
  for (const value of [oldRevision, newRevision, oldVersion, version]) {
    assert.ok(preview.output.includes(value), "Preview shows both revisions and versions");
  }
  const unconfirmed = f.run("upgrade");
  assert.notEqual(unconfirmed.status, 0);
  assert.match(unconfirmed.output, /confirmation/i);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");

  assert.equal(f.run("upgrade", "--yes").status, 0);
  const record = JSON.parse(await f.read(recordPath));
  assert.equal(record.version, version);
  assert.equal(record.revision, newRevision);
  assert.equal(await f.npmRequest(), null);
});

test("a CI-built registry release migrates the existing adopter validation check to the exact package", async (t) => {
  const f = await createInstalledFixture(t, {
    registry: { ciBuild: true, publishedRevision: newRevision },
  });
  const before = await f.read(workflowPath);
  const oldWorkflow = parse(before);
  assert.ok(before.includes(".git#" + oldRevision));
  const preview = f.run("upgrade", "--plan");
  assert.equal(preview.status, 0, preview.output);
  assert.ok(preview.output.includes(newRevision));
  assert.equal(await f.read(workflowPath), before);
  assert.equal(f.git("status", "--porcelain"), "");

  const result = f.run("upgrade", "--yes");
  assert.equal(result.status, 0, result.output);
  const record = JSON.parse(await f.read(recordPath));
  const updated = await f.read(workflowPath);
  const newWorkflow = parse(updated);
  assert.equal(record.revision, newRevision);
  assert.ok(updated.includes("@rodush/grait@" + record.version));
  assert.ok(updated.includes(newRevision));
  assert.ok(!updated.includes(".git#" + newRevision));
  assert.equal(newWorkflow.name, oldWorkflow.name);
  assert.deepEqual(Object.keys(newWorkflow.jobs), Object.keys(oldWorkflow.jobs));
  for (const key of Object.keys(oldWorkflow.jobs))
    assert.equal(newWorkflow.jobs[key].name, oldWorkflow.jobs[key].name);
});

test("an unpinned upgrade gives recovery guidance when running provenance is missing", async (t) => {
  const f = await createInstalledFixture(t, { runtimeRevision: null });
  const before = await f.snapshot();
  const failed = f.run("upgrade", "--yes");
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /provenance|(?:cannot|could not|unable to) verify/i);
  assert.match(failed.output, /--revision|install/i);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(await f.npmRequest(), null);
});

test("an unpinned upgrade rejects registry metadata that differs from the published release", async (t) => {
  const f = await createInstalledFixture(t, { registry: { publishedRevision: oldRevision } });
  const before = await f.snapshot();
  const failed = f.run("upgrade", "--yes");
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /provenance|(?:cannot|could not|unable to) verify/i);
  assert.match(failed.output, /--revision|install/i);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(await f.npmRequest(), null);
});

test("an inferred revision must match the pending upgrade before recovery", async (t) => {
  const f = await createInstalledFixture(t, {
    runtimeRevision: oldRevision,
    fetchedRevision: newRevision,
  });
  await f.pendingUpgrade(newRevision);
  const before = await f.snapshot();

  const refused = f.run("upgrade", "--yes");
  assert.notEqual(refused.status, 0);
  assert.match(refused.output, /interrupted upgrade.*recorded.*revision/i);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(await f.npmRequest(), null);

  const preview = f.upgrade("--plan");
  assert.equal(preview.status, 0);
  assert.match(preview.output, /recover/i);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.upgrade("--yes").status, 0);
  assert.equal(JSON.parse(await f.read(recordPath)).revision, newRevision);
});

test("a pinned upgrade previews and applies new managed artifacts and ownership, then repeats unchanged", async (t) => {
  const f = await createInstalledFixture(t);
  const before = await f.snapshot();
  const head = f.git("rev-parse", "HEAD");
  const version = f.run("--version").output.trim();

  const preview = f.upgrade("--plan");
  assert.equal(preview.status, 0, "An installed CLI can preview a pinned upgrade");
  assert.ok(preview.output.includes(newRevision), "Show the new pin before writing");
  assert.match(preview.output, /grait\.yml/);
  assert.doesNotMatch(preview.output, /^(?:--- |[+]{3} |@@)|grait:policy:start/m);
  assert.match(preview.output, /\bupgrade\b/i);
  assert.ok(preview.output.includes(oldRevision), "Show the installed revision");
  assert.ok(preview.output.includes(oldVersion), "Show the installed version");
  assert.ok(preview.output.includes(version), "Show the target version");
  const workflowPin = new RegExp("(?:workflow|validation)[^\\n]*" + newRevision, "i");
  assert.match(preview.output, workflowPin);
  assert.match(preview.output, /\bchang(?:e|ed|es)\b[\s\S]*\.github\/workflows\/grait\.yml/i);

  const patch = f.upgrade("--plan", "--show-diff");
  assert.equal(patch.status, 0, "A detailed preview accepts --show-diff");
  assert.match(patch.output, /^@@/m);
  assert.match(patch.output, /^[+].*grait:policy:start/m);
  assert.match(patch.output, workflowPin);
  assert.match(f.run("upgrade", "--help").output, /--show-diff/);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");

  const applied = f.upgrade("--yes", "--show-diff");
  assert.equal(applied.status, 0, "A confirmed CLI invocation applies the pinned upgrade");
  assert.match(applied.output, /^@@/m);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  const record = JSON.parse(await f.read(recordPath));
  assert.notEqual(record.version, oldVersion);
  assert.equal(record.version, version);
  assert.equal(record.revision, newRevision);
  assert.deepEqual(record.project, {
    name: "Service",
    context: "Workflow policy for Service.",
  });
  assert.ok((await f.read(workflowPath)).includes(newRevision));
  assert.ok(!(await f.read(workflowPath)).includes(oldRevision));
  assert.ok((await f.read("AGENTS.md")).includes("grait:policy:start version=" + version));
  for (const path of ["AGENTS.md", workflowPath]) {
    assert.equal(
      record.artifacts[path].hash,
      createHash("sha256")
        .update(await f.read(path))
        .digest("hex"),
    );
  }
  assert.equal(f.run("validate").status, 0, "The new metadata validates against the new artifacts");

  const after = await f.snapshot();
  const status = f.git("status", "--porcelain");
  assert.equal(f.upgrade("--yes").status, 0);
  assert.deepEqual(await f.snapshot(), after);
  assert.equal(f.git("status", "--porcelain"), status);
});

test("a pinned upgrade preserves local text outside managed blocks and project-owned files", async (t) => {
  const f = await createInstalledFixture(t);
  const projectInstructions = "# Revised application instructions\n\nRun the project CI checks.\n";
  const additionalInstructions = "\n## Project note\n\nRetain the local deployment procedure.\n";
  const codexModel = 'model = "project-model"\n\n';
  const agents = (await f.read("AGENTS.md")).replace(agentInstructions, projectInstructions);
  const codex = codexModel + (await f.read(".codex/config.toml"));
  const customFiles = {
    "workflow.config.json": (await f.read("workflow.config.json")).replace(
      '"maxConcurrentWorkers": 5',
      '"maxConcurrentWorkers": 2',
    ),
    ".github/CODEOWNERS": "/app/ @application-owner\n" + (await f.read(".github/CODEOWNERS")),
    [applicationPath]: "print('custom application')\n",
  };
  for (const [path, content] of Object.entries({
    ...customFiles,
    "AGENTS.md": agents + additionalInstructions,
    ".codex/config.toml": codex,
  }))
    await f.write(path, content);

  const applied = f.upgrade("--yes");
  assert.equal(applied.status, 0, "Local edits outside managed content permit upgrade");
  assert.doesNotMatch(applied.output, /^(?:--- |[+]{3} |@@)|grait:policy:start/m);
  const version = f.run("--version").output.trim();
  const upgradedAgents = await f.read("AGENTS.md");
  const upgradedCodex = await f.read(".codex/config.toml");
  assert.ok(upgradedAgents.startsWith(projectInstructions));
  assert.ok(upgradedAgents.endsWith(additionalInstructions));
  assert.ok(upgradedCodex.startsWith(codexModel));
  for (const content of [upgradedAgents, upgradedCodex])
    assert.ok(content.includes("grait:policy:start version=" + version));
  for (const [path, content] of Object.entries(customFiles))
    assert.equal(await f.read(path), content);
  assert.equal(f.run("validate").status, 0);
});

test("a pinned upgrade reports drift inside a managed block before writing", async (t) => {
  const f = await createInstalledFixture(t);
  const changed = (await f.read("AGENTS.md")).replace(
    "Workflow policy for Service.",
    "Locally changed managed text.",
  );
  await f.write("AGENTS.md", changed);
  const before = await f.snapshot();

  const preview = f.upgrade("--plan");
  assert.match(preview.output, /drift|conflict|modified/i);
  assert.match(preview.output, /AGENTS\.md/);
  assert.deepEqual(await f.snapshot(), before);

  const apply = f.upgrade("--yes");
  assert.notEqual(apply.status, 0, "A confirmed upgrade cannot overwrite a managed conflict");
  assert.match(apply.output, /AGENTS\.md/);
  assert.deepEqual(await f.snapshot(), before);
});

test("an upgrade can preview a requested Git revision from a checkout", async (t) => {
  const f = await createInstalledFixture(t, {
    runtimeRevision: null,
    fetchedRevision: newRevision,
  });
  const before = await f.snapshot();

  const preview = f.upgrade("--plan");
  assert.equal(preview.status, 0, "A checkout can preview an upgrade at the requested pin");
  assert.ok(preview.output.includes(fetchedCliOutput));
  assert.ok(preview.output.includes(newRevision));
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("an older GRAIT package delegates an upgrade pinned to a Git prefix", async (t) => {
  const f = await createInstalledFixture(t, {
    runtimeRevision: oldRevision,
    fetchedRevision: newRevision,
  });
  const prefix = newRevision.slice(0, 12);

  const applied = f.run("upgrade", "--revision", prefix, "--yes");
  assert.equal(applied.status, 0, "An older package can apply the selected upgrade");
  assert.ok(applied.output.includes(fetchedCliOutput));
  assert.equal(JSON.parse(await f.read(recordPath)).revision, newRevision);
  assert.ok((await f.read(workflowPath)).includes(newRevision));
  assert.equal(
    f.git(
      "status",
      "--porcelain",
      "--ignored",
      "package.json",
      "package-lock.json",
      "node_modules",
    ),
    "",
  );
});

test("an explicit upgrade prefix resolves the exact published CI package and uses its full SHA", async (t) => {
  const f = await createInstalledFixture(t, {
    runtimeRevision: oldRevision,
    fetchedRelease: { sourceRevision: newRevision },
  });
  const result = f.run("upgrade", "--revision", newRevision.slice(0, 12), "--yes");
  assert.equal(result.status, 0, result.output);
  const record = JSON.parse(await f.read(recordPath));
  assert.equal(record.revision, newRevision);
  assert.ok((await f.read(workflowPath)).includes("@rodush/grait@" + record.version));

  const wrongRelease = await createInstalledFixture(t, {
    runtimeRevision: oldRevision,
    fetchedRelease: { resolvedRevision: newRevision, sourceRevision: oldRevision },
  });
  const before = await wrongRelease.snapshot();
  const rejected = wrongRelease.run("upgrade", "--revision", newRevision.slice(0, 12), "--yes");
  assert.notEqual(rejected.status, 0);
  assert.deepEqual(await wrongRelease.snapshot(), before);
});

test("an unavailable upgrade revision fails without writing the project", async (t) => {
  const f = await createInstalledFixture(t);
  const before = await f.snapshot();
  const result = f.run("upgrade", "--revision", oldRevision, "--yes");
  assert.notEqual(result.status, 0);
  assert.ok(
    (await f.npmRequest())?.endsWith("#" + oldRevision),
    "Try to fetch the selected revision",
  );
  assert.match(result.output, /fetch|install|download/i);
  assert.ok(result.output.includes(oldRevision));
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("an upgrade refuses to run a fetched package with a mismatched Git revision", async (t) => {
  const f = await createInstalledFixture(t, {
    runtimeRevision: null,
    fetchedRevision: oldRevision,
  });
  const before = await f.snapshot();

  const applied = f.upgrade("--yes");
  assert.notEqual(applied.status, 0);
  assert.ok(
    (await f.npmRequest())?.endsWith("#" + newRevision),
    "Try to fetch the selected revision",
  );
  assert.match(applied.output, /verif|mismatch|different|does not match/i);
  assert.ok(!applied.output.includes(fetchedCliOutput), "Do not invoke an unverifiable package");
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.git("status", "--porcelain"), "");
});
