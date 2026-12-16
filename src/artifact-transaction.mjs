import { rm } from "node:fs/promises";
import { applyArtifacts, recoverArtifacts, stageArtifacts } from "./artifact-stage.mjs";
import { privateStagingDirectory } from "./installer-services.mjs";
import { CLI_COMMANDS } from "../scripts/lib/constants.mjs";

/**
 * Prevents starting a new operation while another artifact transaction remains pending.
 * @param {object} store - Setup state store.
 * @param {string} operation - Requested artifact operation.
 * @returns {object|undefined} The pending transaction when one exists.
 */
export function pendingArtifactTransaction(store, operation) {
  const transaction = store.state.artifactTransaction;
  const pendingOperation = transaction?.operation ?? CLI_COMMANDS.INIT;
  if (transaction && pendingOperation !== operation)
    throw new Error(
      `Another artifact operation is interrupted. Retry grait ${pendingOperation} from its original worktree and pinned package.`,
    );
  return transaction;
}

/**
 * Removes the completed artifact transaction record.
 * @param {object} store - Setup state store.
 * @param {object} transaction - Transaction checkpoint to clear or restore on failure.
 * @returns {Promise<void>} Resolves after the checkpoint is cleared.
 */
async function clearTransaction(store, transaction) {
  delete store.state.artifactTransaction;
  try {
    await store.save();
  } catch (error) {
    // Preserve the recovery files if the checkpoint could still refer to them.
    store.state.artifactTransaction = transaction;
    throw error;
  }
}

/**
 * Resumes or rolls back an interrupted artifact transaction.
 * @param {object} options - Recovery inputs.
 * @param {string} options.root - Target project root.
 * @param {object} options.store - Setup state store.
 * @param {object} options.transaction - Interrupted transaction checkpoint.
 * @returns {Promise<void>} Resolves after rollback and transaction cleanup.
 */
export async function recoverArtifactTransaction({ root, store, transaction }) {
  await recoverArtifacts({ root, stateDirectory: transaction.directory, id: transaction.id });
  await clearTransaction(store, transaction);
  await rm(transaction.directory, { recursive: true, force: true });
}

/**
 * Confirms the staged change set matches the accepted plan.
 * @param {object[]} expected - Changes approved in the preview.
 * @param {object[]} actual - Changes produced by the staged plan.
 * @returns {void} Throws if the change sets differ.
 */
export function assertExpectedChanges(expected, actual) {
  if (
    actual.length !== expected.length ||
    actual.some(
      ({ path, before, after }, index) =>
        path !== expected[index].path ||
        before !== expected[index].before ||
        after !== expected[index].after,
    )
  )
    throw new Error("Project artifacts changed since preview. Review the plan and retry.");
}

/**
 * Applies one artifact transaction while holding the target's setup lock.
 * @param {object} options - Transaction inputs.
 * @param {string} options.root - Target project root.
 * @param {object} options.store - Setup state store.
 * @param {string} options.revision - GRAIT revision used for the operation.
 * @param {string} options.operation - Artifact operation name.
 * @param {Object.<string, (string|null)>} options.artifacts - Desired artifact contents.
 * @param {object[]} options.changes - Changes approved in the preview.
 * @param {Function} options.onPlan - Callback that reviews the final plan.
 * @returns {Promise<void>} Resolves after the approved artifact transaction is applied.
 */
export async function applyArtifactTransaction({
  root,
  store,
  revision,
  operation,
  artifacts,
  changes,
  onPlan,
}) {
  const directory = await privateStagingDirectory(root, "grait-artifacts-");
  try {
    const plan = await stageArtifacts({ root, artifacts, stateDirectory: directory });
    assertExpectedChanges(changes, plan.changes);
    await onPlan?.(plan);
    const transaction = { directory, id: plan.id, revision, operation };
    store.state.artifactTransaction = transaction;
    await store.save();
    await applyArtifacts({ root, stateDirectory: directory, id: plan.id });
    await clearTransaction(store, transaction);
  } finally {
    if (!store.state.artifactTransaction) await rm(directory, { recursive: true, force: true });
  }
}
