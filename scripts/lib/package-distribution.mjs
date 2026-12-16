import { SOURCE_REPOSITORY } from "./constants.mjs";

export const repository = SOURCE_REPOSITORY;
export const ciTarball = "ci-tarball-v1";
/** Pattern source of a full 40-character Git object ID. */
export const FULL_SHA_PATTERN = "[a-f0-9]{40}";
export const fullSha = new RegExp(`^${FULL_SHA_PATTERN}$`, "i");
export const registryVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
