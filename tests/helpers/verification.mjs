import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runGitCommand } from "./git.mjs";
import { createScratchDirectory } from "./files.mjs";

export const digest = "a".repeat(64);

export const expected = ["accepted behavior"];

export async function createVerificationRepository(t) {
  const root = await createScratchDirectory(t, "grait-verification-test-");
  runGitCommand(root, "init", "--quiet");
  await writeFile(join(root, "adapter.mjs"), adapter);
  const logPath = join(root, "execution-log.jsonl");
  await writeFile(join(root, ".gitignore"), "execution-log.jsonl\n");
  async function commit(report, { exit, output } = {}) {
    await writeFile(join(root, "report.json"), JSON.stringify({ report, exit, output }));
    runGitCommand(root, "add", "--all");
    runGitCommand(
      root,
      "-c",
      "user.name=GRAIT Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "test: commit verification state",
    );
    return runGitCommand(root, "rev-parse", "HEAD");
  }
  return {
    root,
    logPath,
    commit,
    args(head, baseline, phase = "red", expectedFailures = expected) {
      return {
        root,
        head,
        baseline,
        phase,
        expectedFailures,
        issue: 12,
        acceptanceDigest: digest,
        runner: { install: [], command: [process.execPath, "adapter.mjs", logPath] },
      };
    },
    async logs() {
      return (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    },
  };
}

export const adapter = `
import { appendFileSync, readFileSync } from "node:fs";
const value = JSON.parse(readFileSync("report.json", "utf8"));
appendFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), home: process.env.HOME, userprofile: process.env.USERPROFILE, gitCredential: !!process.env.GH_TOKEN, modelCredential: !!process.env.OPENAI_API_KEY, projectCredential: !!process.env.PROJECT_TOKEN, codexHome: !!process.env.CODEX_HOME }) + "\\n");
process.stdout.write(value.output === undefined ? JSON.stringify(value.report) : value.output);
process.exitCode = value.exit === undefined ? (value.report.failed.length || value.report.infrastructureErrors.length ? 1 : 0) : value.exit;
`;
