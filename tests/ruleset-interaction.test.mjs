import test from "node:test";
import assert from "node:assert/strict";
import { repo, rules, createRulesetInteractionScenario } from "./helpers/ruleset-interaction.mjs";

test("completed manually verifies complete canonical rules read-only in staging and activation", async () => {
  for (const phase of ["stage", "activate"]) {
    const f = createRulesetInteractionScenario({ phase });
    assert.deepEqual(await f.run(), { enforcement: phase === "stage" ? "staged" : "active" });
    assert.equal(f.questions.length, 1);
    assert.ok(f.logs.some((line) => /manually|manual/i.test(line) && /verified/i.test(line)));
    assert.equal(f.calls.filter(({ method }) => method !== "GET").length, 0);
    for (let id = 1; id <= rules.length; id++)
      assert.ok(f.calls.some(({ path }) => path === `repos/${repo}/rulesets/${id}`));
  }
});

test("packaged staging verifies manual setup while preserving a previously active delivery ruleset", async () => {
  const f = createRulesetInteractionScenario({
    phase: "stage",
    mutate: (actual) => {
      actual[0].enforcement = "active";
    },
  });

  const result = await f.run({ preserveActiveBranchRules: true }).catch((error) => {
    if (error.code !== "RULESET_SETUP_PENDING") throw error;
    return { enforcement: "pending" };
  });

  assert.deepEqual(result, { enforcement: "staged" });
  assert.equal(f.questions.length, 1);
  assert.equal(f.writes(), 0);
  for (let id = 2; id <= rules.length; id++)
    assert.ok(
      f.calls.some(
        ({ path, method }) => method === "GET" && path === `repos/${repo}/rulesets/${id}`,
      ),
    );
});

test("manual verification after a partial write never performs additional rule writes", async () => {
  const f = createRulesetInteractionScenario({ failedWrite: true });
  assert.deepEqual(await f.run(), { enforcement: "active" });
  assert.equal(f.writes(), 1);
  const writeIndex = f.calls.findIndex(({ method }) => method !== "GET");
  assert.ok(f.calls.slice(writeIndex + 1).every(({ method }) => method === "GET"));
});

test("completed rejects incomplete or weakened rules and waits for another explicit decision", async () => {
  for (const mutate of [
    (actual) => actual.pop(),
    (actual) => {
      actual[0].enforcement = "disabled";
    },
    (actual) => {
      actual[0].conditions.ref_name.include = ["refs/heads/unrelated"];
    },
    (actual) => {
      actual[0].rules
        .find(({ type }) => type === "required_status_checks")
        .parameters.required_status_checks.pop();
    },
    (actual) => {
      actual[0].bypass_actors.push({
        actor_id: 999,
        actor_type: "Integration",
        bypass_mode: "always",
      });
    },
    (actual) => {
      actual[1].bypass_actors[0].actor_id = 999;
    },
  ]) {
    const f = createRulesetInteractionScenario({ mutate, answers: ["completed", "pause"] });
    await assert.rejects(f.run(), (error) => error.code === "RULESET_SETUP_PENDING");
    assert.equal(f.questions.length, 2);
    assert.equal(f.writes(), 0);
    assert.ok(!f.logs.some((line) => /Manual ruleset configuration verified/.test(line)));
  }
});

test("verification errors are redacted and do not count as acknowledgement", async () => {
  for (const verificationFailure of [
    Object.assign(new Error("synthetic-sensitive-http-body"), { status: 503 }),
    new Error("synthetic-sensitive-network-message"),
  ]) {
    const f = createRulesetInteractionScenario({
      verificationFailure,
      answers: ["completed", null],
    });
    await assert.rejects(f.run(), (error) => error.code === "RULESET_SETUP_PENDING");
    const output = f.logs.join("\n");
    assert.doesNotMatch(output, /synthetic-sensitive|synthetic-secret/);
    if (verificationFailure.status) assert.match(output, /HTTP 503/);
    assert.equal(f.questions.length, 2);
    assert.equal(f.writes(), 0);
  }
});

test("only explicit continue or dedicated acknowledgement accepts unenforced rules", async () => {
  for (const answers of [["continue"], ["yes", "continue"]]) {
    const f = createRulesetInteractionScenario({ answers });
    assert.deepEqual(await f.run(), { enforcement: "unenforced" });
    assert.ok(f.logs.some((line) => /Explicit acknowledgement received/.test(line)));
    assert.equal(f.writes(), 0);
  }
  const acknowledged = createRulesetInteractionScenario({ answers: [] });
  assert.deepEqual(await acknowledged.run({ acknowledgeUnenforced: true }), {
    enforcement: "unenforced",
  });
  assert.equal(acknowledged.questions.length, 0);
  assert.ok(
    acknowledged.logs.some((line) => line.includes(`https://github.com/${repo}/settings/rules`)),
  );
});

test("pause empty input and EOF leave rules pending instead of acknowledging", async () => {
  for (const answer of ["pause", "", null]) {
    const f = createRulesetInteractionScenario({ answers: [answer] });
    await assert.rejects(f.run(), (error) => error.code === "RULESET_SETUP_PENDING");
    assert.equal(f.questions.length, 1);
    assert.equal(f.writes(), 0);
    assert.ok(!f.logs.some((line) => /Explicit acknowledgement received/.test(line)));
  }
});
