import { createSetupServiceFixture } from "./setup-fixture.mjs";

export const isStateChangingCall = (call) => call.method !== "GET" && call.path !== "graphql";

export const graphMutation = (call) =>
  call.path === "graphql" && /^\s*mutation\b/.test(call.body.query);

export async function createSetupCommandFixture(t, overrides) {
  const value = await createSetupServiceFixture(overrides);
  t.after(() => value.close());
  return value;
}
