import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { HARNESS, SUPPORTED_HARNESSES } from "./constants.mjs";

/**
 * Runs a child process with bounded output and execution time.
 * @param {string} program Executable to launch.
 * @param {string[]} [args=[]] Arguments to the executable.
 * @param {object} [options={}] Child process settings.
 * @param {string|Buffer} [options.input] Input to write to a piped stdin.
 * @param {boolean} [options.interactive=false] Whether the child inherits terminal input and output.
 * @param {boolean} [options.allowFailure=false] Whether to return a nonzero exit code instead of rejecting.
 * @param {string} [options.cwd=process.cwd()] Child process working directory.
 * @param {NodeJS.ProcessEnv} [options.env=process.env] Environment passed to the child.
 * @param {number} [options.timeoutMs] Timeout in milliseconds. Defaults to ten minutes, or zero for interactive processes.
 * @returns {Promise<{stdout: string, stderr: string, code: number|null}>} Captured output and exit code, or null code on signal termination.
 */
export async function command(program, args = [], options = {}) {
  const {
    input,
    interactive = false,
    allowFailure = false,
    cwd = process.cwd(),
    env = process.env,
    timeoutMs = interactive ? 0 : 600000,
  } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      shell: false,
      stdio: interactive ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let exceeded = false;
    /**
     * Collects child output and terminates the child if it exceeds the output limit.
     * @param {Buffer} chunk Output from the child process.
     * @param {"out"|"err"} channel Stream that produced the chunk.
     * @returns {void}
     */
    const collect = (chunk, channel) => {
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) + chunk.length > 8 * 1024 * 1024) {
        exceeded = true;
        child.kill("SIGKILL");
        return;
      }
      if (channel === "out") stdout += chunk;
      else stderr += chunk;
    };
    child.stdout?.on("data", (chunk) => collect(chunk, "out"));
    child.stderr?.on("data", (chunk) => collect(chunk, "err"));
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs)
      : null;
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error(`Unable to run ${program}; check that it is installed and accessible`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut || exceeded)
        reject(new Error(`${program} exceeded its execution or output limit`));
      else if (code !== 0 && !allowFailure)
        reject(
          new Error(
            `${program} command failed (exit ${code ?? "signal"}); resolve the reported setup step and rerun`,
          ),
        );
      else resolve({ stdout, stderr, code });
    });
    child.stdin?.on("error", () => {});
    if (!interactive) child.stdin?.end(input);
  });
}

/**
 * Obtains an affirmative setup confirmation unless already authorized by the operator.
 * @param {string} message Prompt text.
 * @param {boolean} [yes=false] Explicit affirmative confirmation.
 * @returns {Promise<void>} Resolves when the step is confirmed.
 */
export async function confirm(message, yes = false) {
  if (yes) return;
  if (!process.stdin.isTTY)
    throw new Error(
      "Interactive confirmation is required; inspect --plan and use --yes to authorize it explicitly",
    );
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`${message} [y/N] `);
    if (!/^y(?:es)?$/i.test(answer.trim()))
      throw new Error("Setup cancelled before applying this step");
  } finally {
    terminal.close();
  }
}

/**
 * Copies the environment with configured credentials and provider overrides removed.
 * @param {NodeJS.ProcessEnv} [environment=process.env] Environment to filter.
 * @returns {NodeJS.ProcessEnv} Filtered copy for child processes.
 */
export function withoutCredentials(environment = process.env) {
  const result = { ...environment };
  for (const name of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "PROJECT_TOKEN",
    "CODEX_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "COPILOT_GITHUB_TOKEN",
    "CODEX_ACCESS_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
    "AUTOMATION_TOKEN",
    "REVIEW_TOKEN",
    "AUTOMATION_APP_PRIVATE_KEY",
    "REVIEW_APP_PRIVATE_KEY",
    "RELEASE_APP_PRIVATE_KEY",
    "RELEASE_TOKEN",
  ])
    delete result[name];
  for (const name of Object.keys(result))
    if (
      name.startsWith("COPILOT_PROVIDER_") ||
      ["COPILOT_PROVIDERS_CONFIG", "COPILOT_MODEL", "COPILOT_OFFLINE"].includes(name)
    )
      delete result[name];
  return result;
}

/**
 * Checks native harness authentication where supported and can start its login flow.
 * @param {"codex"|"claude"|"copilot"} harness Native CLI to check.
 * @param {{login: boolean=}} [options={}] Whether to allow interactive sign-in.
 * @returns {Promise<void>} Resolves after checking the harness or completing sign-in.
 */
export async function requireSubscription(harness, { login = false } = {}) {
  if (!SUPPORTED_HARNESSES.includes(harness))
    throw new Error("Choose Codex, Claude Code, or GitHub Copilot CLI");
  if (harness === HARNESS.COPILOT) {
    // Copilot exposes native OAuth login, but no documented auth-status command.
    // Its interactive client owns account/plan validation; a version is not proof
    // of entitlement and no model request is made to probe one here.
    await command(HARNESS.COPILOT, ["--version"], { env: withoutCredentials() });
    if (login)
      await command(HARNESS.COPILOT, ["login"], { interactive: true, env: withoutCredentials() });
    return;
  }
  const statusArgs = harness === HARNESS.CODEX ? ["login", "status"] : ["auth", "status"];
  let status = await command(harness, statusArgs, {
    allowFailure: true,
    env: withoutCredentials(),
  });
  if (status.code !== 0 && login) {
    await command(harness, harness === HARNESS.CODEX ? ["login"] : ["auth", "login"], {
      interactive: true,
      env: withoutCredentials(),
    });
    status = await command(harness, statusArgs, { allowFailure: true, env: withoutCredentials() });
  }
  let subscription = false;
  if (harness === HARNESS.CODEX)
    subscription = /logged in using ChatGPT/i.test(status.stdout + status.stderr);
  else {
    try {
      const account = JSON.parse(status.stdout);
      subscription = account.loggedIn === true && account.authMethod === "claude.ai";
    } catch {
      /* Unknown status formats never authorize API billing. */
    }
  }
  if (status.code !== 0 || !subscription)
    throw new Error(
      "A native subscription login is required. Use codex login or claude auth login to sign in with your plan; API billing or an unrecognized login method is not accepted by this setup",
    );
}
