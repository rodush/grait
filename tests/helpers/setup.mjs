import { setupFixture } from "./setup-fixture.mjs";

export const mutation = (call) => call.method !== "GET" && call.path !== "graphql";

export const graphMutation = (call) =>
  call.path === "graphql" && /^\s*mutation\b/.test(call.body.query);

export async function fixture(t, overrides) {
  const value = await setupFixture(overrides);
  t.after(() => value.close());
  return value;
}
