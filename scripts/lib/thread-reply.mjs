import { readFile } from "node:fs/promises";
import { CLI_OPTIONS } from "./constants.mjs";

const POSITIVE_INTEGER = /^[1-9]\d*$/;

/**
 * Parses a required positive integer option.
 * @param {object} values - Parsed CLI option values.
 * @param {string} option - Option name without dashes.
 * @param {string} description - What the number identifies, for the error message.
 * @returns {number} The parsed number.
 */
function positiveOption(values, option, description) {
  const value = values[option] || "";
  if (!POSITIVE_INTEGER.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error(`Provide --${option} with a positive ${description}`);
  return Number(value);
}

/**
 * Validates the options of a review thread reply and reads its body.
 * @param {object} values - Parsed CLI option values.
 * @returns {Promise<{pr: number, comment: number, body: string}>} The PR number, comment ID, and unmodified body.
 */
export async function readReplyRequest(values) {
  const pr = positiveOption(values, CLI_OPTIONS.PR, "PR number");
  const comment = positiveOption(values, CLI_OPTIONS.COMMENT, "comment ID");
  const path = values[CLI_OPTIONS.BODY_FILE];
  if (!path) throw new Error(`Provide --${CLI_OPTIONS.BODY_FILE} with the reply text`);
  const body = await readFile(path, "utf8").catch((error) => {
    throw new Error(`Cannot read the body file ${path} (${error.code})`);
  });
  if (!body.trim()) throw new Error(`The body file ${path} is blank`);
  return { pr, comment, body };
}
