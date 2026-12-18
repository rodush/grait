import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const args = process.argv.slice(2);
const [, command] = args;
const checks = ["check", "bundle:check", "format:check", "lint:md"];
const trace = process.env.GRAIT_VALIDATION_TRACE;
const recordTraceEvent = (event, name) => appendFile(trace, JSON.stringify({ event, name }) + "\n");
const hasFlag = (name) => args.includes(name) || args.includes(`${name}=true`);
const readOptionValue = (name) => {
  const withValue = args.find((arg) => arg.startsWith(`${name}=`));
  return withValue ? withValue.slice(name.length + 1) : args[args.indexOf(name) + 1];
};

if (args.includes("pack")) {
  if (!hasFlag("--dry-run") || !hasFlag("--ignore-scripts"))
    throw new Error("Packaging must use dry-run and suppress lifecycle scripts");
  const cache = args.some((arg) => arg === "--cache" || arg.startsWith("--cache="))
    ? readOptionValue("--cache")
    : (process.env.npm_config_cache ?? process.env.NPM_CONFIG_CACHE);
  const logs = args.some((arg) => arg === "--logs-dir" || arg.startsWith("--logs-dir="))
    ? readOptionValue("--logs-dir")
    : (process.env.npm_config_logs_dir ?? process.env.NPM_CONFIG_LOGS_DIR ?? join(cache, "_logs"));
  try {
    await mkdir(cache, { recursive: true });
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, "probe.log"), "npm can write its packaging log\n");
    await recordTraceEvent("pack", logs);
  } catch (error) {
    console.error(`npm error ${error.code}: cannot write packaging logs at ${logs}`);
    process.exitCode = 1;
  }
} else if (args[0] === "run" && checks.includes(command)) {
  await recordTraceEvent("start", command);
  if (process.env.GRAIT_VALIDATION_SCENARIO === "mixed") {
    const deadline = Date.now() + 5000;
    while (
      !checks.every((check) =>
        readFileSync(trace, "utf8").includes(JSON.stringify({ event: "start", name: check })),
      )
    ) {
      if (Date.now() > deadline)
        throw new Error("Independent npm scripts did not start concurrently");
      await setTimeout(10);
    }

    console.log(
      `FULL STDOUT ${command}\n` +
        "verbose stdout from mock check\n".repeat(1500) +
        `END STDOUT ${command}`,
    );
    console.error(
      `FULL STDERR ${command}\n` +
        "verbose stderr from mock check\n".repeat(1500) +
        `END STDERR ${command}`,
    );
    if (command === "bundle:check") {
      console.error("Generated bundles differ. Run npm run bundle.");
      process.exitCode = 1;
    } else if (command === "format:check") {
      console.error("npm error code EACCES: permission denied accessing format cache");
      process.exitCode = 1;
    } else {
      await setTimeout(150);
    }
  } else if (
    process.env.GRAIT_VALIDATION_SCENARIO === "warning-before-check-failure" &&
    command === "check"
  ) {
    console.error(
      'npm warn Unknown env config "link-audit-profile". This will stop working in the next major version of npm.',
    );
    console.log("Complete link audit trace begins\n" + "Examining repository links\n".repeat(1500));
    console.error("Broken local link: docs/missing-guide.md");
    process.exitCode = 1;
  }
  await recordTraceEvent("finish", command);
} else {
  throw new Error(`Unexpected npm invocation ${JSON.stringify(args)}`);
}
