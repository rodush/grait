import { parse } from "yaml";

const roleProfileMarker = /^# grait:role-profile:(?:start|end)(?=\r?$)/gm;
const roleProfileBlock =
  /^# grait:role-profile:start\r?\n[\s\S]*?^# grait:role-profile:end(?=\r?$)/m;
const frontmatter = /^(---(\r?\n))([\s\S]*?)(\r?\n---)(?=\r?\n|$)/;

/**
 * Extracts the managed role-profile block from Markdown frontmatter.
 * @param {string} content Agent role Markdown content.
 * @returns {string|undefined} Managed block, if present.
 * @throws {Error} If role-profile markers are malformed or duplicated.
 */
export function managedRoleFrontmatter(content) {
  const markers = content.match(roleProfileMarker);
  if (!markers) return undefined;
  const match = content.match(frontmatter)?.[3].match(roleProfileBlock);
  if (markers.length !== 2 || !match)
    throw new Error("Malformed or duplicate GRAIT managed role profile");
  return match[0];
}

/**
 * Refreshes managed defaults in the role frontmatter while preserving user settings.
 * @param {string} content Agent role Markdown content.
 * @param {Record<string, unknown>} fields Default role settings to insert where the user has not supplied them.
 * @returns {string} Agent role content with the managed setting block updated.
 */
export function applyRoleFrontmatter(content, fields) {
  const managed = managedRoleFrontmatter(content);
  if (!managed && !Object.keys(fields).length) return content;
  const header = content.match(frontmatter);
  if (!header) return content;

  const [original, opening, newline, yaml, closing] = header;
  let unmanaged = yaml;
  if (managed) {
    const index = yaml.search(roleProfileBlock);
    const before = yaml.slice(0, index);
    const after = yaml.slice(index + managed.length);
    unmanaged = before ? before.replace(/\r?\n$/, "") + after : after.replace(/^\r?\n/, "");
  }
  const settings = parse(unmanaged) ?? {};
  const overrides = Object.entries(fields).filter(([key]) => !Object.hasOwn(settings, key));
  const lines = overrides.length
    ? [
        "",
        "# grait:role-profile:start",
        ...overrides.map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
        "# grait:role-profile:end",
      ].join(newline)
    : "";
  return opening + unmanaged + lines + closing + content.slice(original.length);
}
