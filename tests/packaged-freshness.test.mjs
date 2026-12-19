import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { command } from "../scripts/lib/setup-process.mjs";
import {
  sourceRoot,
  sourceUrl,
  version,
  stateChanging,
  readOnly,
  createSourceRemote,
  cloneSourceTarget,
  loadPackagedGate,
  assertPasses,
  assertRefused,
  assertWarns,
  assertUpdateCommand,
  minimum,
  commitManifestOnRemote,
  createRemoteWithMinimum,
  assertMinimumRejected,
} from "./helpers/packaged-freshness.mjs";
import { runGitCommand, configureGitIdentity } from "./helpers/git.mjs";
import {
  buildSteps,
  capturePrintedCommands,
  createCleanCheckout,
  dirtyChanges,
  extractPrintedCommands,
  readDocumentedCommands,
  runCommandsWithStubs,
  assertInstalledAfterBuild,
  assertNotInstalled,
  assertRanNoBuildOrInstall,
} from "./helpers/registry-free-install.mjs";

test("a packaged CLI built from the source default-branch tip passes for every command", async (t) => {
  const f = await createSourceRemote(t);
  await assertPasses(await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: f.tip }));
});

test("a same-version packaged CLI whose revision the default branch contains passes for every command", async (t) => {
  const f = await createSourceRemote(t);
  await assertPasses(await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: f.release }));
});

test("a same-version packaged release passes from a story checkout that lacks the default-branch tip", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { branch: "branch-build" });
  const head = runGitCommand(root, "rev-parse", "HEAD");
  await assertPasses(await loadPackagedGate(t, f, root, { revision: f.release }));
  assert.equal(runGitCommand(root, "rev-parse", "HEAD"), head);
});

test("a same-version packaged release passes in a shallow checkout through credential-free fetches", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { shallow: true });
  assert.equal(runGitCommand(root, "rev-parse", "--is-shallow-repository"), "true");
  const run = await loadPackagedGate(t, f, root, { revision: f.release });
  await assertPasses(run);
  const fetches = run.calls.filter(({ args }) => args.includes("fetch"));
  assert.ok(fetches.length);
  for (const { args, env } of fetches) {
    const helper = args.indexOf("credential.helper=");
    assert.ok(helper > 0 && args[helper - 1] === "-c" && helper < args.indexOf("fetch"));
    assert.ok(!args.some((arg) => /^credential\.helper=.+/.test(arg)));
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) assert.equal(env?.[name], undefined, name);
  }
});

test("a same-version packaged CLI built from a branch outside default-branch history is refused", async (t) => {
  const f = await createSourceRemote(t);
  const run = await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: f.branchBuild });
  await assertRefused(run);
  await assertWarns(run);
});

test("a same-version packaged CLI built on top of the default-branch tip is refused", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { branch: "ahead-build" });
  await assertRefused(await loadPackagedGate(t, f, root, { revision: f.aheadBuild }));
});

test("a same-version packaged CLI built on top of the default-branch tip warns for read-only commands", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { branch: "ahead-build" });
  await assertWarns(await loadPackagedGate(t, f, root, { revision: f.aheadBuild }));
});

test("a same-version packaged CLI whose revision is unknown to the checkout is refused", async (t) => {
  const f = await createSourceRemote(t);
  await assertRefused(
    await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: "c".repeat(40) }),
  );
});

test("a same-version packaged CLI outside default-branch history is refused in a shallow checkout", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { shallow: true });
  await assertRefused(await loadPackagedGate(t, f, root, { revision: f.branchBuild }));
});

test("a same-version packaged CLI without a source revision is refused for state-changing commands", async (t) => {
  const f = await createSourceRemote(t);
  await assertRefused(await loadPackagedGate(t, f, cloneSourceTarget(f), {}));
});

test("a same-version packaged CLI without a source revision warns for read-only commands", async (t) => {
  const f = await createSourceRemote(t);
  await assertWarns(await loadPackagedGate(t, f, cloneSourceTarget(f), {}));
});

test("an older packaged CLI is refused even when the default branch contains its revision", async (t) => {
  const f = await createSourceRemote(t);
  const run = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.release,
    runningVersion: "5.4.2",
  });
  await assertRefused(run);
  await assertWarns(run);
});

test("a newer packaged CLI passes regardless of its revision", async (t) => {
  const f = await createSourceRemote(t);
  await assertPasses(
    await loadPackagedGate(t, f, cloneSourceTarget(f), {
      revision: f.branchBuild,
      runningVersion: "5.5.0",
    }),
  );
});

test("the refusal for an older packaged CLI names the global update command", async (t) => {
  const f = await createSourceRemote(t);
  const { gate } = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.release,
    runningVersion: "5.4.2",
  });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => (assertUpdateCommand(message, version), true),
      commandName,
    );
});

test("the refusal for a packaged branch build names the global update command", async (t) => {
  const f = await createSourceRemote(t);
  const { gate } = await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: f.branchBuild });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => (assertUpdateCommand(message, version), true),
      commandName,
    );
});

test("the read-only warning for an older packaged CLI names the global update command", async (t) => {
  const f = await createSourceRemote(t);
  const { gate, warnings } = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.release,
    runningVersion: "5.4.2",
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await gate(commandName);
    assertUpdateCommand(warnings.join("\n"), version);
  }
});

test("the read-only warning for a packaged branch build names the global update command", async (t) => {
  const f = await createSourceRemote(t);
  const { gate, warnings } = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.branchBuild,
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await gate(commandName);
    assertUpdateCommand(warnings.join("\n"), version);
  }
});

test("a packaged release stays refused for state-changing commands when shallow history cannot be fetched", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { shallow: true });
  const { gate } = await loadPackagedGate(t, f, root, { revision: f.release, failDeepening: true });
  for (const commandName of stateChanging)
    await assert.rejects(() => gate(commandName), commandName);
});

test("a packaged release warns that freshness is unverified for read-only commands when shallow history cannot be fetched", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f, { shallow: true });
  const { gate, warnings } = await loadPackagedGate(t, f, root, {
    revision: f.release,
    failDeepening: true,
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await assert.doesNotReject(() => gate(commandName), commandName);
    assert.ok(
      warnings.some((message) => /cannot verify/i.test(message)),
      commandName,
    );
  }
});

test("an installation pin still decides for a packaged CLI whose revision the default branch contains", async (t) => {
  const f = await createSourceRemote(t);
  const root = cloneSourceTarget(f);
  await mkdir(join(root, ".grait"));
  await writeFile(
    join(root, ".grait/installation.json"),
    JSON.stringify({ version, revision: f.tip }),
  );
  const { gate } = await loadPackagedGate(t, f, root, { revision: f.release });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => /install-global/.test(message) && !/npm install --global/.test(message),
      commandName,
    );
});

const belowMinimum = "5.1.9";
const betweenVersion = "5.3.0";
const raisedMinimum = "5.5.0";
const raisedVersion = "5.5.1";
test("a packaged CLI at the minimum passes for every command while main's version is newer", async (t) => {
  const f = await createRemoteWithMinimum(t);
  await assertPasses(
    await loadPackagedGate(t, f, cloneSourceTarget(f), {
      revision: f.release,
      runningVersion: minimum,
    }),
  );
});

test("a packaged CLI between the minimum and main's version passes for every command", async (t) => {
  const f = await createRemoteWithMinimum(t);
  await assertPasses(
    await loadPackagedGate(t, f, cloneSourceTarget(f), {
      revision: f.release,
      runningVersion: betweenVersion,
    }),
  );
});

test("a version bump on main that leaves the minimum unchanged keeps the previous release passing", async (t) => {
  const f = await createRemoteWithMinimum(t);
  const previous = f.tip;
  await commitManifestOnRemote(f, raisedVersion, { graitMinCliVersion: minimum });
  await assertPasses(await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: previous }));
});

test("a packaged CLI between the minimum and main's version passes in a shallow checkout", async (t) => {
  const f = await createRemoteWithMinimum(t);
  const root = cloneSourceTarget(f, { shallow: true });
  await assertPasses(
    await loadPackagedGate(t, f, root, { revision: f.release, runningVersion: betweenVersion }),
  );
});

test("a packaged CLI between the minimum and main's version stays refused when its revision is not in main's history", async (t) => {
  const f = await createRemoteWithMinimum(t);
  const run = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.branchBuild,
    runningVersion: betweenVersion,
  });
  await assertRefused(run);
  await assertWarns(run);
});

test("a packaged CLI between the minimum and main's version stays refused without a source revision", async (t) => {
  const f = await createRemoteWithMinimum(t);
  const run = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    runningVersion: betweenVersion,
  });
  await assertRefused(run);
  await assertWarns(run);
});

test("the refusal below the minimum names the minimum and its update command", async (t) => {
  const f = await createRemoteWithMinimum(t);
  const { gate } = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.release,
    runningVersion: belowMinimum,
  });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => {
        assert.match(message, /Refusing grait/);
        assertUpdateCommand(message, minimum);
        assert.ok(
          !message.includes(`@rodush/grait@${version}`),
          "main's version is not the remedy",
        );
        return true;
      },
      commandName,
    );
});

test("the read-only warning below the minimum names the minimum and its update command", async (t) => {
  const f = await createRemoteWithMinimum(t);
  const { gate, warnings } = await loadPackagedGate(t, f, cloneSourceTarget(f), {
    revision: f.release,
    runningVersion: belowMinimum,
  });
  for (const commandName of readOnly) {
    warnings.length = 0;
    await gate(commandName);
    assertUpdateCommand(warnings.join("\n"), minimum);
  }
});

test("a missing minimum on main refuses state-changing commands and warns for read-only ones", async (t) => {
  await assertMinimumRejected(t, await createSourceRemote(t), {});
});

for (const [label, value] of [
  ["a two-part version", "5.2"],
  ["a v-prefixed version", "v5.2.0"],
  ["a prerelease", "5.2.0-rc.1"],
  ["a range", ">=5.2.0"],
  ["an empty string", ""],
  ["a number", 5],
  ["null", null],
])
  test(`a malformed minimum on main (${label}) refuses state-changing commands and warns for read-only ones`, async (t) => {
    await assertMinimumRejected(t, await createSourceRemote(t), { graitMinCliVersion: value });
  });

test("a minimum above main's version refuses state-changing commands and warns for read-only ones", async (t) => {
  await assertMinimumRejected(t, await createSourceRemote(t), {
    graitMinCliVersion: raisedMinimum,
  });
});

test("the refusal after a merge raises the minimum names the minimum, its npm command and the registry-free install", async (t) => {
  const f = await createSourceRemote(t);
  await commitManifestOnRemote(f, raisedVersion, { graitMinCliVersion: raisedMinimum });
  const { gate } = await loadPackagedGate(t, f, cloneSourceTarget(f), { revision: f.release });
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gate(commandName),
      ({ message }) => {
        assertUpdateCommand(message, raisedMinimum);
        for (const step of [
          /npm ci/,
          /npm run bundle/,
          /node scripts\/pack-package\.mjs --revision=\S+ --output=\S+/,
          /npm install --global --ignore-scripts (?!@rodush)\S+/,
        ])
          assert.match(message, step);
        return true;
      },
      commandName,
    );
});

test("a packaged CLI built from the tip that raised the minimum passes before that version is published", async (t) => {
  const f = await createSourceRemote(t);
  const tip = await commitManifestOnRemote(f, raisedVersion, { graitMinCliVersion: raisedMinimum });
  await assertPasses(
    await loadPackagedGate(t, f, cloneSourceTarget(f), {
      revision: tip,
      runningVersion: raisedVersion,
    }),
  );
});

test("an installation pin does not depend on the minimum declared on main", async (t) => {
  const f = await createSourceRemote(t);
  await commitManifestOnRemote(f, raisedVersion, {});
  const root = cloneSourceTarget(f);
  await mkdir(join(root, ".grait"));
  await writeFile(join(root, ".grait/installation.json"), JSON.stringify({ version }));
  await assertPasses(await loadPackagedGate(t, f, root, { revision: f.release }));
});

test("source scripts whose revision the default branch contains but that lack its tip stay refused", async (t) => {
  const f = await createSourceRemote(t);
  const root = join(f.directory, "source");
  runGitCommand(f.directory, "clone", "--quiet", f.remote, root);
  configureGitIdentity(root, "Freshness Test");
  runGitCommand(root, "reset", "--quiet", "--hard", f.release);
  await cp(join(sourceRoot, "scripts"), join(root, "scripts"), { recursive: true });
  await writeFile(
    join(root, "workflow.config.json"),
    JSON.stringify({ controllerRepository: "rodush/grait" }),
  );
  runGitCommand(root, "remote", "set-url", "origin", sourceUrl);
  assert.equal(runGitCommand(root, "rev-parse", "HEAD"), f.release);
  const { gateCliFreshness } = await import(
    pathToFileURL(join(root, "scripts/lib/freshness.mjs")).href
  );
  const run = (program, args, options) =>
    command(
      program,
      args.map((arg) => (arg === sourceUrl ? f.remote : arg)),
      options,
    );
  for (const commandName of stateChanging)
    await assert.rejects(
      () => gateCliFreshness(commandName, { root, git: run }),
      /Refusing grait/,
      commandName,
    );
});

const commandSources = {
  "the printed refusal": async (t) => {
    const { checkout, sources } = await capturePrintedCommands(t);
    return { checkout, commands: extractPrintedCommands(sources.refusal) };
  },
  "the printed read-only warning": async (t) => {
    const { checkout, sources } = await capturePrintedCommands(t);
    return { checkout, commands: extractPrintedCommands(sources.warning) };
  },
  "the documented commands": async (t) => ({
    checkout: await createCleanCheckout(t),
    commands: await readDocumentedCommands(),
  }),
};

for (const [sourceName, loadCommands] of Object.entries(commandSources)) {
  test(`${sourceName} build and install from a clean checkout`, async (t) => {
    const { checkout, commands } = await loadCommands(t);
    assertInstalledAfterBuild(await runCommandsWithStubs(t, checkout, commands));
  });

  for (const [changeName, makeChange] of Object.entries(dirtyChanges))
    test(`${sourceName} stop before building when the checkout has ${changeName}`, async (t) => {
      const { checkout, commands } = await loadCommands(t);
      await makeChange(checkout);
      assertRanNoBuildOrInstall(await runCommandsWithStubs(t, checkout, commands));
    });

  for (const failedStep of buildSteps)
    test(`${sourceName} do not install globally when "${failedStep}" fails`, async (t) => {
      const { checkout, commands } = await loadCommands(t);
      assertNotInstalled(await runCommandsWithStubs(t, checkout, commands, failedStep));
    });
}
