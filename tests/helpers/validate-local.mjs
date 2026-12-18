import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const sourceRoot = fileURLToPath(new URL("../..", import.meta.url));

const npmMock = fileURLToPath(new URL("./validation-npm.mjs", import.meta.url));

export async function createValidationFixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "grait-local-validation-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  const trace = join(directory, "npm.jsonl");
  await mkdir(bin);
  await writeFile(trace, "");
  await writeFile(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${npmMock}" "$@"\n`, {
    mode: 0o700,
  });
  const env = {
    PATH: [bin, process.env.PATH].join(delimiter),
    HOME: directory,
    TMPDIR: directory,
    GRAIT_VALIDATION_TRACE: trace,
  };
  return {
    directory,
    env,
    options: { cwd: sourceRoot, env, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 },
    async events() {
      return (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    },
  };
}

export function isOutsideWorktree(path) {
  const relativePath = relative(sourceRoot, resolve(path));
  return relativePath.startsWith("../") || isAbsolute(relativePath);
}

async function diagnosticText(path) {
  const metadata = await stat(path).catch(() => undefined);
  if (metadata?.isFile()) return readFile(path, "utf8");
  if (metadata?.isDirectory()) {
    const entries = await readdir(path, { withFileTypes: true });
    return (
      await Promise.all(
        entries
          .filter((entry) => entry.isFile())
          .map((entry) => readFile(join(path, entry.name), "utf8")),
      )
    ).join("\n");
  }
  return "";
}

export async function advertisedDiagnostics(output) {
  const paths = [...new Set(output.match(/\/[^\s`"'<>()[\],;]+/g) || [])].filter(isOutsideWorktree);
  return (await Promise.all(paths.map(diagnosticText))).join("\n");
}
