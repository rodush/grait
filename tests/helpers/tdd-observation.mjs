import test from "node:test";
import reporter from "../../scripts/adapters/node-test-reporter.mjs";

export async function assertionReport(cause) {
  async function* events() {
    yield {
      type: "test:fail",
      data: {
        file: "/work/project/tests/behavior.mjs",
        name: "public contract",
        details: { error: { cause } },
      },
    };
  }
  let result = "";
  for await (const chunk of reporter(events())) result += chunk;
  return JSON.parse(result);
}
