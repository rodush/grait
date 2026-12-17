import { lstat, readFile } from "node:fs/promises";
import { command } from "./setup-process.mjs";
import {
  appJwt,
  githubRequest,
  registerApp,
  rolePermissions,
  verifyInstallation,
} from "./setup-apps.mjs";
import { SetupState } from "./setup-state.mjs";
import { sameLogin } from "./policy.mjs";
import { PUBLISHING_IDENTITIES, REPOSITORY_VARIABLES } from "./constants.mjs";

/**
 * Reads the configured human authentication token.
 * @returns {Promise<string>} The configured token or the active GitHub CLI token.
 */
export async function humanToken() {
  return process.env.GH_TOKEN || (await command("gh", ["auth", "token"])).stdout.trim();
}

/**
 * Reads the token associated with a workflow role.
 * @param {string} repo Repository name in owner/name form.
 * @param {"writer"|"reviewer"} role Publishing role.
 * @param {{cwd: string=, fetcher: (function((string|URL|Request), RequestInit=):Promise.<Response>)=}} [options] Setup-state directory and request implementation.
 * @returns {Promise<string>} Short-lived installation token for the role.
 */
export async function roleToken(repo, role, { cwd = process.cwd(), fetcher = fetch } = {}) {
  if (!PUBLISHING_IDENTITIES.includes(role))
    throw new Error("Choose writer or reviewer publishing identity");
  const { state } = await SetupState.read(repo, cwd);
  const app = state.apps[role];
  if (!app?.pem || !app.id || !app.installed)
    throw new Error(
      `Run setup on this host or securely import the existing ${role} App credentials; never create replacement identities just to change hosts`,
    );
  return mintRoleToken(app, { repo, role, fetcher });
}

/**
 * Creates a short-lived token for the selected workflow role.
 * @param {object} app Verified publishing App credentials.
 * @param {{repo: string, role: "writer"|"reviewer", fetcher: function((string|URL|Request), RequestInit=):Promise.<Response>}} options Installation and request settings.
 * @returns {Promise<string>} Short-lived installation token.
 */
async function mintRoleToken(app, { repo, role, fetcher }) {
  const installation = await verifyInstallation(app, { repo, role, fetcher });
  const result = await githubRequest(`app/installations/${installation.id}/access_tokens`, {
    method: "POST",
    token: appJwt(app),
    fetcher,
    body: { repositories: [repo.split("/")[1]], permissions: rolePermissions(role) },
  });
  if (!result.token || !result.expires_at)
    throw new Error("GitHub did not return a short-lived installation token");
  return result.token;
}

export const publishingRoles = {
  writer: {
    app: "AUTOMATION_APP_ID",
    bot: "AUTOMATION_BOT_USER_ID",
    login: REPOSITORY_VARIABLES.AUTOMATION_LOGIN,
  },
  reviewer: {
    app: "REVIEW_APP_ID",
    bot: "REVIEW_BOT_USER_ID",
    login: REPOSITORY_VARIABLES.REVIEW_LOGIN,
  },
};

/**
 * Validates and returns a positive numeric identity.
 * @param {*} value Candidate numeric ID.
 * @returns {number|undefined} Positive safe integer, or undefined when invalid.
 */
export function identityNumber(value) {
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Resolves the configured writer and reviewer app bindings.
 * @param {{writer: object=, reviewer: object=}} apps Saved publishing App identities.
 * @returns {Object.<string, string>} Repository-variable names mapped to verified IDs.
 */
export function publishingBindings(apps) {
  const { writer, reviewer } = apps ?? {};
  if (
    ![writer?.id, reviewer?.id, writer?.botUserId, reviewer?.botUserId].every(
      (id) => identityNumber(id) !== undefined,
    )
  )
    throw new Error("Missing or invalid publishing App or bot user IDs; complete clean setup");
  if (
    String(writer.id) === String(reviewer.id) ||
    String(writer.botUserId) === String(reviewer.botUserId)
  )
    throw new Error("Writer and reviewer require distinct verified App and bot user IDs");
  return Object.fromEntries(
    Object.entries(publishingRoles).flatMap(([role, names]) => [
      [names.app, String(apps[role].id)],
      [names.bot, String(apps[role].botUserId)],
    ]),
  );
}

/**
 * Builds a map of publishing variables for the target repository.
 * @param {Array<{name: string, value: string}>} entries Repository Actions variables.
 * @returns {Map<string, string>} Variable names and their values.
 */
export function publishingVariableMap(entries) {
  const identityNames = new Set(Object.values(publishingRoles).flatMap(Object.values));
  const variables = new Map();
  for (const { name, value } of entries) {
    if (identityNames.has(name) && variables.has(name))
      throw new Error(
        `Duplicate repository publishing identity variable ${name}; reconcile the bindings before clean setup`,
      );
    variables.set(name, value);
  }
  return variables;
}

/**
 * Validates the repository publishing app bindings.
 * @param {Map<string, string>} variables Repository Actions variables.
 * @param {{writer: object=, reviewer: object=}} apps Saved publishing App identities.
 * @returns {void}
 * @throws {Error} If repository variables do not match the saved App bindings.
 */
export function assertPublishingBindings(variables, apps) {
  for (const [name, expected] of Object.entries(publishingBindings(apps))) {
    if (!variables.has(name))
      throw new Error(
        `Missing repository publishing identity variable ${name}; complete clean setup`,
      );
    const recorded = variables.get(name);
    if (typeof recorded !== "string" || !identityNumber(recorded))
      throw new Error(
        `Invalid repository publishing identity variable ${name}; complete clean setup`,
      );
    if (recorded !== expected)
      throw new Error(
        `Host publishing identities differ from the repository's recorded Apps: ${name}`,
      );
  }
}

/**
 * Validates publishing app bindings during initial setup.
 * @param {Map<string, string>} variables Existing repository Actions variables.
 * @param {object} state Local setup state containing saved App identities.
 * @returns {void}
 * @throws {Error} If existing identities are incomplete or differ from saved bindings.
 */
export function assertSetupPublishingBindings(variables, state) {
  const names = Object.values(publishingRoles);
  const numeric = names.flatMap(({ app, bot }) => [app, bot]);
  const recorded = numeric.filter((name) => variables.has(name));
  const hasLogin = names.some(({ login }) => variables.has(login));
  if (!recorded.length && !hasLogin) return;
  if (recorded.length === numeric.length) {
    publishingBindings(
      Object.fromEntries(
        Object.entries(publishingRoles).map(([role, { app, bot }]) => [
          role,
          {
            id: identityNumber(variables.get(app)),
            botUserId: identityNumber(variables.get(bot)),
          },
        ]),
      ),
    );
    return;
  }
  if (recorded.length && state.setupPublishingBindingsPending) {
    const expected = publishingBindings(state.apps);
    if (recorded.every((name) => variables.get(name) === expected[name])) return;
  }
  throw new Error("Incomplete repository publishing identities; complete clean setup");
}

/**
 * Resolves the credential for the requested publishing app.
 * @param {{role: "writer"|"reviewer", variables: Map<string, string>, app: object=, keyPath: string=}} options Publishing role, repository bindings, saved App, and optional key path.
 * @returns {Promise<{app: object, needsBinding: boolean}>} Resolved App credentials and whether repository bindings must be recorded.
 * @throws {Error} If the saved App or imported key does not match the repository identity.
 */
async function resolvePublishingAppCredential({ role, variables, app, keyPath }) {
  const names = publishingRoles[role];
  const id = identityNumber(variables.get(names.app));
  const botUserId = identityNumber(variables.get(names.bot));
  if (id && app?.id && app.id !== id)
    throw new Error(`Saved ${role} App ID differs from the repository's identity`);
  if (botUserId && app?.botUserId !== undefined && app.botUserId !== botUserId)
    throw new Error(`Saved ${role} bot user ID differs from the repository's identity`);
  if (keyPath) {
    if (!id || !botUserId)
      throw new Error(`No recorded numeric ${role} binding for key import; complete clean setup`);
    /**
     * Creates the diagnostic for an unreadable imported publishing key.
     * @returns {Error} Error identifying the role whose key could not be read.
     */
    const unreadable = () =>
      new Error(`Cannot read the existing ${role} App key from --${role}-key PATH`);
    const info = await lstat(keyPath).catch(() => {
      throw unreadable();
    });
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error(
        "Imported App keys must be private files owned by you (chmod 600), not symlinks",
      );
    app = {
      ...app,
      name: app?.name || `grait-${role}-${id}`,
      id,
      botUserId,
      pem: await readFile(keyPath, "utf8").catch(() => {
        throw unreadable();
      }),
      phase: "installed",
      installed: true,
    };
  }
  if (id && (!app?.id || !app.pem))
    throw new Error(
      `Import the existing ${role} App key with --${role}-key PATH; setup will not create a replacement identity`,
    );
  if (botUserId && !app?.botUserId)
    throw new Error(`Missing saved ${role} bot user ID; complete clean setup`);
  return { app, needsBinding: !id || !botUserId };
}

/**
 * Checks required publishing credentials before making changes.
 * @param {{variables: Map<string, string>, apps: object=, keys: object}} options Existing bindings, saved Apps, and optional key paths.
 * @returns {Promise<void>}
 */
export async function preflightPublishingAppCredentials({ variables, apps = {}, keys }) {
  for (const role of Object.keys(publishingRoles))
    await resolvePublishingAppCredential({ role, variables, app: apps[role], keyPath: keys[role] });
}

/**
 * Prepares and validates the configured publishing apps.
 * @param {{repo: string, ownerType: string, store: object, token: string, variables: Map<string, string>, keys: object, openBrowser: Function}} options Setup inputs and persistence services.
 * @returns {Promise<void>}
 */
export async function preparePublishingApps({
  repo,
  ownerType,
  store,
  token,
  variables,
  keys,
  openBrowser,
}) {
  let needsBindings = false;
  const owner = repo.split("/")[0];
  for (const role of Object.keys(publishingRoles)) {
    const { app, needsBinding } = await resolvePublishingAppCredential({
      role,
      variables,
      app: store.state.apps[role],
      keyPath: keys[role],
    });
    let saved = app;
    if (!saved?.installed)
      saved = await registerApp({ role, repo, owner, ownerType, store, token, openBrowser });
    const {
      token: _token,
      login: _login,
      ...verified
    } = await verifyPublishingIdentity(saved, { repo, role });
    store.state.apps[role] = verified;
    needsBindings ||= needsBinding;
    await store.save();
  }
  publishingBindings(store.state.apps);
  store.state.enabled = false;
  if (needsBindings) store.state.setupPublishingBindingsPending = true;
  await store.save();
}

/**
 * Confirms the active credential belongs to the expected publishing identity.
 * @param {object} app Saved App credentials and identity.
 * @param {{repo: string, role: "writer"|"reviewer", fetcher: (function((string|URL|Request), RequestInit=):Promise.<Response>)=}} options Repository, publishing role, and request implementation.
 * @returns {Promise<object>} Verified App identity with its bot login, bot user ID, and token.
 */
export async function verifyPublishingIdentity(app, { repo, role, fetcher = fetch }) {
  if (!app?.pem || !app.id || !app.installed)
    throw new Error(
      `Missing approved ${role} App credentials; import the existing key before continuing`,
    );
  const remote = await githubRequest("app", { token: appJwt(app), fetcher });
  if (
    !Number.isSafeInteger(remote?.id) ||
    remote.id < 1 ||
    remote.id !== app.id ||
    !/^[a-z0-9-]+$/.test(remote.slug || "")
  )
    throw new Error(`Authenticated ${role} App ID differs from the approved publishing identity`);
  if (!sameLogin(remote.owner?.login, repo.split("/")[0]))
    throw new Error(`Authenticated ${role} App owner differs from the approved repository owner`);
  const login = `${remote.slug}[bot]`;
  const identified = {
    ...app,
    id: remote.id,
    slug: remote.slug,
    clientId: remote.client_id || app.clientId || String(remote.id),
  };
  const token = await mintRoleToken(identified, { repo, role, fetcher });
  const bot = await githubRequest(`users/${encodeURIComponent(login)}`, {
    token,
    fetcher,
  });
  if (
    bot?.type !== "Bot" ||
    !sameLogin(bot.login, login) ||
    !Number.isSafeInteger(bot.id) ||
    bot.id < 1 ||
    (app.botUserId !== undefined && bot.id !== app.botUserId)
  )
    throw new Error(
      `Authenticated ${role} App bot user ID differs from the approved publishing identity`,
    );
  return { ...identified, login, botUserId: bot.id, token };
}
