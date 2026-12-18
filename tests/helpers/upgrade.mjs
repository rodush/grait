import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SetupState } from "../../scripts/lib/setup-state.mjs";
import { stageArtifacts } from "../../src/artifact-stage.mjs";
import { planInstallation } from "../../src/installer.mjs";

export const oldRevision = "a1".repeat(20);

export const newRevision = "b2".repeat(20);

export const oldVersion = "0.0.1";

const registryPackage = "@rodush/grait";

export const workflowPath = ".github/workflows/grait.yml";

export const applicationPath = "app/main.py";

export const agentInstructions = "# Application instructions\n\nRun the local Python tests.\n";

const cliSource = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));

export const fetchedCliOutput = "Running the fetched GRAIT fixture";

export async function createInstalledFixture(
  t,
  { runtimeRevision = newRevision, fetchedRevision, registry, fetchedRelease } = {},
) {
  const temporary = await mkdtemp(join(tmpdir(), "grait-upgrade-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, "project");
  const packageName = registry ? registryPackage : "grait";
  const installation = join(temporary, "runtime/node_modules", packageName, "dist/cli.mjs");
  const checkout = join(temporary, "checkout/dist/cli.mjs");
  const lockfile = join(temporary, "runtime/package-lock.json");
  const commands = join(temporary, "commands");
  const fetchLog = join(temporary, "fetch.log");
  const sourceFixture = join(temporary, "source.mjs");
  const registryManifest =
    registry || fetchedRelease
      ? {
          name: registryPackage,
          version: JSON.parse(
            await readFile(new URL("../../package.json", import.meta.url), "utf8"),
          ).version,
          graitSourceRevision: fetchedRelease?.sourceRevision ?? runtimeRevision,
          repository: { type: "git", url: "git+https://github.com/rodush/grait.git" },
          ...((registry?.ciBuild || fetchedRelease) && { graitDistribution: "ci-tarball-v1" }),
          publishConfig: { registry: "https://registry.npmjs.org" },
        }
      : undefined;
  const env = {
    PATH: commands + delimiter + process.env.PATH,
    HOME: temporary,
    TMPDIR: temporary,
    ...(registryManifest && { NODE_OPTIONS: "--import=" + sourceFixture }),
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const run = (...args) => {
    const result = spawnSync(
      process.execPath,
      [runtimeRevision ? installation : checkout, "--cwd", join(root, "app"), ...args],
      {
        cwd: temporary,
        env,
        encoding: "utf8",
      },
    );
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const write = async (path, content) => {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  };
  const read = (path) => readFile(join(root, path), "utf8");

  const packageLock = (revision) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/grait": {
          resolved: "git+https://github.com/rodush/grait.git#" + revision,
        },
      },
    });
  if (runtimeRevision) {
    await mkdir(dirname(installation), { recursive: true });
    await copyFile(cliSource, installation);
    if (registry) {
      await writeFile(
        join(dirname(installation), "../package.json"),
        JSON.stringify(registryManifest),
      );
    } else await writeFile(lockfile, packageLock(runtimeRevision));
  } else {
    await mkdir(dirname(checkout), { recursive: true });
    await copyFile(cliSource, checkout);
  }
  if (registryManifest) {
    const { graitSourceRevision, ...sourceManifest } = registryManifest;
    const sourceRevision = fetchedRelease?.resolvedRevision ?? graitSourceRevision;
    await writeFile(
      sourceFixture,
      `import { readFile } from "node:fs/promises";
const sha = ${JSON.stringify(sourceRevision)};
const source = "https://raw.githubusercontent.com/rodush/grait/" + sha;
globalThis.fetch = async (input) => {
  const url = new URL(input);
  const commit = "/repos/rodush/grait/commits/";
  if (url.hostname === "api.github.com" && url.pathname.startsWith(commit) &&
      sha.startsWith(url.pathname.slice(commit.length))) return Response.json({ sha });
  if (url.href === source + "/package.json") return Response.json(${JSON.stringify(sourceManifest)});
  if (url.href === source + "/dist/cli.mjs" && !${Boolean(registry?.ciBuild || fetchedRelease)})
    return new Response(await readFile(${JSON.stringify(cliSource)}));
  return new Response(null, { status: 404 });
};
`,
    );
  }
  await mkdir(commands);
  await writeFile(
    join(commands, "npm"),
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join, relative } = require("node:path");
const args = process.argv.slice(2);
const gitPackage = args.find((arg) => arg.startsWith("git+https://github.com/rodush/grait.git#"));
const prefix = args.find((arg) => arg.startsWith("--prefix="))?.slice("--prefix=".length)
  ?? (args.includes("--prefix") ? args[args.indexOf("--prefix") + 1] : process.cwd());
const published = ${JSON.stringify(
      registryManifest
        ? {
            ...registryManifest,
            graitSourceRevision: registry?.publishedRevision ?? fetchedRelease?.sourceRevision,
          }
        : null,
    )};
if (published && args.includes(published.name + "@" + published.version)) {
  if (!args.includes("--registry=https://registry.npmjs.org") || !args.includes("--ignore-scripts"))
    process.exit(1);
  const pkg = join(prefix, "node_modules", published.name);
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify(published));
  writeFileSync(join(pkg, "dist/cli.mjs"), readFileSync(${JSON.stringify(cliSource)}));
  process.exit(0);
}
const requestLog = ${JSON.stringify(fetchLog)};
writeFileSync(requestLog, gitPackage ?? "");
if (!gitPackage || !args.includes("--ignore-scripts") || !relative(${JSON.stringify(root)}, prefix).startsWith("..")) {
  console.error("Fixture requires a canonical Git install with scripts disabled outside the target");
  process.exit(1);
}
if (!${Boolean(fetchedRevision)}) {
  console.error("Fixture Git revision is unavailable");
  process.exit(1);
}
const executable = join(prefix, "node_modules", "grait", "dist", "cli.mjs");
mkdirSync(dirname(executable), { recursive: true });
const cli = readFileSync(${JSON.stringify(cliSource)}, "utf8");
const marker = ${JSON.stringify(`console.log(${JSON.stringify(fetchedCliOutput)});\n`)};
writeFileSync(executable, cli.replace(/^(#![^\\n]*\\n)/, "$1" + marker), { mode: 0o755 });
writeFileSync(join(dirname(executable), "..", "package.json"), JSON.stringify({
  name: "grait",
  version: "0.1.0",
  bin: { grait: "dist/cli.mjs" },
}));
writeFileSync(join(prefix, "package-lock.json"), ${JSON.stringify(packageLock(fetchedRevision))});
`,
    { mode: 0o755 },
  );
  await write("AGENTS.md", agentInstructions);
  await write(applicationPath, "print('project owned')\n");
  git("init", "--quiet", "--initial-branch=main");
  const { artifacts } = await planInstallation({
    root,
    repo: "acme/service",
    verifiedRevision: oldRevision,
    version: oldVersion,
    harness: "codex",
    maintainers: ["operator"],
    project: { name: "Service", context: "Workflow policy for Service." },
  });
  for (const [path, content] of Object.entries(artifacts)) await write(path, content);
  git("add", "--all");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "Installed GRAIT",
  );
  const paths = [...Object.keys(artifacts), applicationPath];
  const snapshot = async () => Promise.all(paths.map(read));
  return {
    git,
    run,
    read,
    write,
    snapshot,
    pendingUpgrade: async (revision) => {
      const stateDirectory = await mkdtemp(join(temporary, "pending-"));
      const plan = await stageArtifacts({
        root,
        stateDirectory,
        artifacts: { [workflowPath]: (await read(workflowPath)).replace(oldRevision, revision) },
      });
      const { directory, state } = await SetupState.read("acme/service", root);
      const store = new SetupState(directory, state);
      await store.acquire();
      try {
        store.state.artifactTransaction = {
          directory: stateDirectory,
          id: plan.id,
          operation: "upgrade",
          revision,
        };
        await store.save();
      } finally {
        await store.release();
      }
    },
    npmRequest: () =>
      readFile(fetchLog, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      }),
    upgrade: (...args) => run("upgrade", "--revision", newRevision, ...args),
  };
}
