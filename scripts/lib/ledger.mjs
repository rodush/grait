import { parseBlock } from "./policy.mjs";

export const STATE_MARKER = "<!-- workflow-state:v1 -->";

/** Formats the note that explains required human attention. */
function humanAttentionNote(attention) {
  // Present operator-provided text as prose, without Markdown or mention side effects.
  const escape =
    /** Escapes Markdown-sensitive characters before adding text to a workflow note. */ (value) =>
      value.replace(/[\\`*_~<>\[\]@]/g, "\\$&");
  return `\n\n**Latest operator blocker** ${escape(attention.blocker)}\n\n**Action required** ${escape(attention.action)}`;
}

export class Ledger {
  /** Initializes the instance with its required state. */
  constructor(api, repo, login, botUserId = login) {
    this.api = api;
    this.repo = repo;
    if (!Number.isSafeInteger(botUserId) || botUserId < 1)
      throw new Error("A verified controller bot user ID is required");
    this.botUserId = botUserId;
    this.entries = new Map();
  }

  /** Loads the issue ledger entry from its existing GitHub comments. */
  async load(number) {
    if (this.entries.has(number)) return this.entries.get(number);
    const comments = await this.api.list(`repos/${this.repo}/issues/${number}/comments`);
    const matches = comments.filter(
      (comment) => comment.user?.id === this.botUserId && comment.body?.startsWith(STATE_MARKER),
    );
    if (matches.length > 1)
      throw new Error(`Multiple controller ledgers on #${number}; human reconciliation required`);
    const comment = matches[0];
    const state = comment ? parseBlock(comment.body, "json") : { version: 1, number };
    if (state.version !== 1 || state.number !== number)
      throw new Error(`Invalid controller ledger on #${number}`);
    const entry = { state, comments, comment, saved: JSON.stringify(state) };
    this.entries.set(number, entry);
    return entry;
  }

  /** Saves the requested operation. */
  async save(number) {
    const entry = await this.load(number);
    const serialized = JSON.stringify(entry.state);
    if (serialized === entry.saved) return;
    const note = entry.state.humanAttention ? humanAttentionNote(entry.state.humanAttention) : "";
    const body = `${STATE_MARKER}\nAutomation state for #${number}. Changes and stop reasons are visible here.${note}\n\n\`\`\`json\n${JSON.stringify(entry.state, null, 2)}\n\`\`\`\n`;
    entry.comment = await this.api.request(
      entry.comment
        ? `repos/${this.repo}/issues/comments/${entry.comment.id}`
        : `repos/${this.repo}/issues/${number}/comments`,
      {
        method: entry.comment ? "PATCH" : "POST",
        body: { body },
      },
    );
    entry.saved = serialized;
  }
}
