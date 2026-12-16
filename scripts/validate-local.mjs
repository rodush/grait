import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { NPM_FLAGS } from "./lib/constants.mjs";

/** Command-line options that only `validate-local` accepts. */
const VALIDATE_OPTIONS = Object.freeze({ PACK: "pack" });

const requiredChecks = ["check", "bundle:check", "format:check", "lint:md"];
const diagnosticLineLimit = 280;
const environmentFailure =
  /\b(?:EACCES|EPERM|EROFS|ENOSPC|ENOENT|ENOTDIR|EISDIR)\b|permission denied|read-only file system|command not found|:\s+not found\s*$/i;
const checkFailure = /\b(?:error|failed|failure|stale|warn)\b/i;

/**
 * Draws a bounded diagnostic from a log while preserving the original on disk.
 * @param {string} logPath Complete check log.
 * @returns {Promise<{environment: boolean, details: string[]}>} Failure classification and excerpt.
 */
async function failureDetails(logPath) {
  const recent = [];
  const errors = [];
  const environmentErrors = [];
  let npmWarning;
  let partial = "";
  /**
   * Retains a small excerpt for the given class of output.
   * @param {string[]} lines Previously retained lines.
   * @param {string} line Bounded log line.
   * @returns {void}
   */
  const keep = (lines, line) => {
    if (lines.length === 3) lines.shift();
    lines.push(line);
  };
  /**
   * Classifies and collects a bounded line of child process output.
   * @param {string} rawLine Log line excerpt.
   * @returns {void}
   */
  const scan = (rawLine) => {
    const line = stripVTControlCharacters(rawLine)
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .trim();
    if (!line) return;
    if (environmentFailure.test(line)) keep(environmentErrors, line);
    else if (/^npm warn\b/i.test(line)) {
      npmWarning = line;
      return;
    } else if (checkFailure.test(line)) keep(errors, line);
    keep(recent, line);
  };
  for await (const chunk of createReadStream(logPath, { encoding: "utf8" })) {
    const lines = chunk.split("\n");
    lines[0] = partial + lines[0];
    partial = lines.pop().slice(0, diagnosticLineLimit);
    for (const line of lines) scan(line.slice(0, diagnosticLineLimit));
  }
  scan(partial);
  const cause = environmentErrors.length ? environmentErrors : [...new Set([...errors, ...recent])];
  return {
    environment: environmentErrors.length > 0,
    details: npmWarning ? [npmWarning, ...cause] : cause,
  };
}

/**
 * Runs one npm check and writes its full combined output to a private log.
 * @param {string} name Check label.
 * @param {string[]} args npm arguments.
 * @param {string} directory Private diagnostics directory.
 * @param {NodeJS.ProcessEnv} env Environment with isolated npm cache and logs.
 * @returns {Promise<boolean>} Whether this check passed.
 */
async function runCheck(name, args, directory, env) {
  const logPath = join(directory, `${name.replaceAll(":", "-")}.log`);
  try {
    const log = await open(logPath, "wx", 0o600);
    let outcome;
    try {
      outcome = await new Promise((resolve) => {
        const child = spawn("npm", args, { env, stdio: ["ignore", log.fd, log.fd] });
        child.once("error", (error) => resolve({ error }));
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
    } finally {
      await log.close();
    }

    if (outcome.code === 0) {
      console.log(`${name}: PASS\n  Log: ${logPath}`);
      return true;
    }
    const { environment, details } = await failureDetails(logPath);
    const { error, code, signal } = outcome;
    const failedInEnvironment = environment || error || signal || code === 126 || code === 127;
    const kind = failedInEnvironment ? "environment/permissions" : "check";
    const status = error?.code || signal || `exit ${code}`;
    const excerpt = error
      ? [`Could not launch npm. Check that npm is installed and accessible.`]
      : details;
    console.log(
      [
        `${name}: FAIL (${kind}, ${status})`,
        ...excerpt.map((line) => `  ${line}`),
        `  Full diagnostics: ${logPath}`,
      ].join("\n"),
    );
    return false;
  } catch (error) {
    console.error(`${name}: FAIL (environment/permissions)\n  ${error.message}\n  Log: ${logPath}`);
    return false;
  }
}

/**
 * Runs independent source checks concurrently and retains private diagnostics.
 * @returns {Promise<void>} Resolves after all selected checks report a result.
 */
async function main() {
  const { values } = parseArgs({ options: { [VALIDATE_OPTIONS.PACK]: { type: "boolean" } } });
  const directory = await mkdtemp(join(tmpdir(), "grait-validation-"));
  const checks = requiredChecks.map((name) => [name, ["run", name]]);
  if (values[VALIDATE_OPTIONS.PACK])
    checks.push([VALIDATE_OPTIONS.PACK, ["pack", "--dry-run", NPM_FLAGS.IGNORE_SCRIPTS]]);

  const cache = join(directory, "npm-cache");
  const npmLogs = join(directory, "npm-logs");
  try {
    await Promise.all([mkdir(cache, { mode: 0o700 }), mkdir(npmLogs, { mode: 0o700 })]);
  } catch (error) {
    throw new Error(
      `Cannot prepare writable npm cache and log directories in ${directory}: ${error.message}`,
      {
        cause: error,
      },
    );
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^npm_config_(?:cache|logs_dir)$/i.test(name)),
  );
  env.npm_config_cache = cache;
  env.npm_config_logs_dir = npmLogs;

  const results = await Promise.all(
    checks.map(([name, args]) => runCheck(name, args, directory, env)),
  );
  console.log(`Validation diagnostics: ${directory}`);
  if (results.includes(false)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`Local validation could not start: ${error.message}`);
  process.exitCode = 1;
});
