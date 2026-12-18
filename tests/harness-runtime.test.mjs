import test from "node:test";
import assert from "node:assert/strict";
import { harnessArguments } from "../scripts/lib/harness-runtime.mjs";
import { readFlagValue } from "./helpers/harness-runtime.mjs";

test("Copilot launch selects the native role effort explicit built-in model and interactive prompt", () => {
  const prompt = "Coordinate the accepted local issue";
  const defaultArgs = harnessArguments("copilot", { prompt });
  assert.equal(readFlagValue(defaultArgs, "--agent"), "grait-orchestrator");
  assert.equal(readFlagValue(defaultArgs, "--effort"), "medium");
  assert.equal(readFlagValue(defaultArgs, "--model"), "auto");
  assert.equal(readFlagValue(defaultArgs, "--interactive"), prompt);
  const selected = harnessArguments("copilot", {
    prompt,
    role: "review",
    profile: { model: "gpt-5", reasoning: "high" },
    reasoning: "medium",
  });
  assert.equal(readFlagValue(selected, "--agent"), "grait-review");
  assert.equal(readFlagValue(selected, "--effort"), "high");
  assert.equal(readFlagValue(selected, "--model"), "gpt-5");
  assert.equal(readFlagValue(selected, "--interactive"), prompt);
  assert.ok(!selected.includes("--allow-all-tools"));
  assert.ok(!selected.includes("--yolo"));
  assert.throws(() =>
    harnessArguments("copilot", { prompt, profile: { model: "external-provider/gpt-5" } }),
  );
});

test("Codex and Claude launch arguments keep their native profile meanings", () => {
  const prompt = "Implement the accepted public behavior";
  const codex = harnessArguments("codex", {
    prompt,
    role: "implement",
    profile: { model: "codex-selected-model", reasoning: "high" },
    reasoning: "medium",
  });
  assert.ok(codex.includes(prompt));
  assert.ok(codex.some((arg) => arg.includes("codex-selected-model")));
  assert.ok(codex.some((arg) => arg.includes("model_reasoning_effort") && arg.includes("high")));
  const claude = harnessArguments("claude", {
    prompt,
    role: "implement",
    profile: { model: "claude-selected-model", reasoning: "high" },
    reasoning: "medium",
  });
  assert.ok(claude.includes(prompt));
  assert.equal(readFlagValue(claude, "--model"), "claude-selected-model");
  assert.equal(readFlagValue(claude, "--effort"), "high");
});
