import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const sourceRoot =
  process.env.GRAIT_TEST_SOURCE_ROOT || fileURLToPath(new URL("../..", import.meta.url));

export const apps = await import(pathToFileURL(resolve(sourceRoot, "scripts/lib/setup-apps.mjs")));

export const { SetupState } = await import(
  pathToFileURL(resolve(sourceRoot, "scripts/lib/setup-state.mjs"))
);

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const pem = privateKey.export({ type: "pkcs8", format: "pem" });

export const repo = "acme/service";

export function createAppDefinition(role = "writer") {
  return {
    id: role === "writer" ? 101 : 102,
    botUserId: role === "writer" ? 10101 : 10102,
    name: `grait-${role}`,
    slug: `grait-${role}`,
    clientId: `Iv1.local-${role}`,
    pem,
    installed: true,
    phase: "installed",
  };
}

export function createAppRegistration(role = "writer") {
  const value = createAppDefinition(role);
  return {
    id: value.id,
    slug: value.slug,
    client_id: value.clientId,
    owner: { login: "acme" },
    permissions: apps.rolePermissions(role),
    pem,
  };
}

export function createAppInstallation(role = "writer") {
  return {
    id: 501,
    app_id: createAppDefinition(role).id,
    account: { login: "acme" },
    permissions: apps.rolePermissions(role),
    suspended_at: null,
  };
}

export async function createPrivateStateStore(t) {
  const cwd = await mkdtemp(join(tmpdir(), "grait-private-state-test-"));
  const result = spawnSync("git", ["init", "--quiet"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0);
  const initial = await SetupState.read(repo, cwd);
  const store = new SetupState(initial.directory, initial.state);
  await store.acquire();
  t.after(async () => {
    await store.release();
    await rm(cwd, { recursive: true, force: true });
  });
  return {
    cwd,
    store,
    directory: initial.directory,
    path: join(initial.directory, "session.json"),
  };
}

export function createMemoryStore(existing) {
  const snapshots = [];
  return {
    state: { version: 1, repo, apps: existing ? { writer: existing } : {} },
    snapshots,
    async save() {
      snapshots.push(structuredClone(this.state));
    },
  };
}

export function decodeHtml(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export async function rawRequest(url, headers) {
  return new Promise((resolveResponse, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      response.resume();
      response.on("end", () => resolveResponse(response.statusCode));
    });
    request.on("error", reject);
    request.end();
  });
}

export function assertAppJwt(token) {
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  assert.ok(
    verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      Buffer.from(parts[2], "base64url"),
    ),
  );
  const header = JSON.parse(Buffer.from(parts[0], "base64url"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url"));
  assert.equal(header.alg, "RS256");
  assert.ok(claims.exp - claims.iat <= 600);
  assert.ok(claims.exp * 1000 > Date.now());
}
