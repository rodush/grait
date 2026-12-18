import assert from "node:assert/strict";
import { access } from "node:fs/promises";

const moduleUrl = new URL("../../src/project-policy.mjs", import.meta.url);

export async function loadPolicyGenerator() {
  const present = await access(moduleUrl).then(
    () => true,
    () => false,
  );
  assert.ok(present, "The project policy generator must be available");
  const module = await import(moduleUrl);
  assert.equal(typeof module.generateProjectArtifacts, "function");
  return module.generateProjectArtifacts;
}

export function convertArtifactsToObject(artifacts) {
  return artifacts instanceof Map ? Object.fromEntries(artifacts) : artifacts;
}

const backgroundTriage =
  /\b(?:triage\b[^.!?\n]*\b(?:background|concurrent(?:ly)?|parallel)|(?:background|concurrent(?:ly)?|parallel)\b[^.!?\n]*\btriage)\b/i;

const assessmentHandoff =
  /\b(?:assessment\b.*\b(?:returns?|returned|handed back|delivered)|(?:returns?|returned|hands? back|hands? over|delivers?|receiv\w*)\b.*\bassessment)\b/i;

const stopTriageAgent =
  /\b(?:stops?|clos(?:e|es|ing)|ends?|terminat\w*|interrupt\w*)\b[^.!?]*\btriage (?:(?:sub-?)?agents?|workers?|assignments?)\b/i;

const releaseWorkerSlot =
  /\b(?:releas|fre|return|reuse|reclaim|remove|exclude)\w*\b[^.!?]*\b(?:worker slots?|worker capacity|worker count)\b/i;

const waitForTerminalWorker =
  /\b(?:after|once|until|confirm\w*|verif\w*)\b[^.!?]*\b(?:stopped|closed|exited|terminated|terminal|(?:has|is|already) completed|no longer (?:active|running))\b/i;

export function assertTriageLifecycle(instructions, destination) {
  assert.ok(backgroundTriage.test(instructions), `${destination} must describe background triage`);

  const workerInstructions = instructions
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " "))
    .filter(
      (rule) =>
        assessmentHandoff.test(rule) && stopTriageAgent.test(rule) && releaseWorkerSlot.test(rule),
    );

  assert.ok(
    workerInstructions.length,
    `${destination} must stop the triage agent and release its worker slot when its assessment returns`,
  );
  assert.ok(
    workerInstructions.some((rule) => waitForTerminalWorker.test(rule)),
    `${destination} must confirm that the triage agent has stopped or already completed before releasing its worker slot`,
  );
}
