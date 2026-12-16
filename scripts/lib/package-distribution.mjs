import { PACKAGE_NAME, SOURCE_REPOSITORY } from "./constants.mjs";

export const repository = SOURCE_REPOSITORY;
export const packageName = PACKAGE_NAME;
export const githubPackages = "https://npm.pkg.github.com";
export const publicNpm = "https://registry.npmjs.org";
export const ciTarball = "ci-tarball-v1";
export const fullSha = /^[a-f0-9]{40}$/i;
export const registryVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
