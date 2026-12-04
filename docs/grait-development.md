# GRAIT development

Use this file when changing GRAIT's policy, automation scripts, reusable roles and skills, harness adapters, or tooling tests. It applies both to the template repository and to GRAIT tooling maintained inside an adopting project. For application features, use the application's own stack and command reference linked from `AGENTS.md`.

## Coding guidelines

On top of general [coding guidelines](./coding-guidelines.md), these are additional and specific to the GRAIT's programming language and ecosystem (JavaScript / NodeJS).

- Choose the newest stable version at least three days old, preserve `.npmrc` maturity settings, and never bypass the age gate.
- Prefer template string literals when creating strings with variables inside, instead of concatenation of the string.
  Example: DO - `This string includes ${variable} from the nearest scope`, DO NOT - "This string includes" + variable + " from the nearest scope".
- Generate valid JSDocs blocks (JavaScript, not TypeScript flavor!) for new or modified functions. Keep documentation accurate and up-to-date.

## Source repository write scope

Agents working on a claimed issue in `rodush/grait` can change GRAIT's source, tests, workflows, package manifests, and policy when the accepted issue requires it. The orchestrator and publisher use [the default-branch `workflow.config.json`](../workflow.config.json) for workflow controls and test verification, with `developmentWriteScope` defining the source writable and protected paths. Testers and implementers still have separate ownership under [the TDD policy](tdd.md).

If the default-branch configuration omits `developmentWriteScope`, its ordinary write scopes and protections apply. GRAIT stops source repository operations when it cannot load or validate that configuration.

Repositories using GRAIT, including repositories created from the GitHub template, use their own `workflow.config.json` write scopes and protected paths. The development scope applies only to `rodush/grait`.

To add a new source path outside the development scope, update `developmentWriteScope` in a scoped PR and let the maintainer review and merge it before using the added path. Keep private Git and GRAIT state outside issue changes. GitHub's required checks, independent review, and human approval and squash merge apply to source changes.

For a source PR that changes `.github/workflows/`, run independent Green for the exact commit before pushing. `grait github push` uses the configured `GH_TOKEN` with workflow write access for that claimed branch. The Writer App opens the PR and handles other branch pushes. The orchestrator reads `sourceCi.requiredChecks` from the trusted default branch when the controller is `rodush/grait` and that config declares `developmentWriteScope`. Other repositories opt in using their own `ci.requiredChecks`. The separate Reviewer App publishes the review after GitHub Actions reports both `Template validation` and `Candidate validation` on the current PR head. `Template validation` validates GitHub's PR merge commit. `Candidate validation` validates the exact PR head. Pushes and manual runs use `Branch validation`. All three run the full suite and repository checks. See [publishing operations](operations.md#tester-first-implementation-and-publishing).

Each source validation job installs dependencies once on one runner. GitHub Actions runs bundle freshness, repository policy, formatting, Markdown lint, and `npm test` in a native `parallel` group and waits for all five steps to succeed. The test suite runs up to three test files in isolated processes to limit CPU contention. Literal npm commands let legacy migration identify the scripts invoked by source CI. On canonical `main` pushes, both registry jobs wait for all validation to succeed.

The installed GRAIT workflow uses one validation command after checkout and runtime setup. Application CI remains configured in the adopting repository.

## Runtime and commands

GRAIT tooling uses Node.js 24 and the npm version recorded in its tooling `package.json`. This runtime supports the automation; the application may use any language. `.npmrc` keeps dependency install scripts disabled and requires package maturity.

Run commands from the tooling package directory, which is the repository root in the unmodified template. When integrating into an existing npm application, document any renamed tooling scripts and their working directory instead of replacing the application's scripts.

| Command                    | Purpose                                                                      |
| -------------------------- | ---------------------------------------------------------------------------- |
| `npm ci`                   | Install locked tooling dependencies                                          |
| `npm run check`            | Check configuration, workflow policy, documentation links, and harness drift |
| `npm test`                 | Run GRAIT automation tests under `tests/*.test.mjs`                          |
| `npm run format:check`     | Check repository formatting                                                  |
| `npm run lint:md`          | Check Markdown                                                               |
| `npm run harness:generate` | Regenerate native adapters after canonical source changes                    |
| `npm run bundle`           | Compile the CLI/runtime entries and regenerate committed `dist/`             |
| `npm run bundle:check`     | Verify committed distribution matches source without modifying files         |
| `npm run validate:local`   | Run repository, bundle, formatting, and Markdown checks concurrently         |

Edit canonical sources first. Regenerate adapters after changing `automation/skills/`, `automation/agents.json`, or role profiles; edit `config/codex.toml` rather than its installed `.codex/config.toml` copy. Configure worker capacity through `maxConcurrentWorkers` in `workflow.config.json`; generation applies that value to the installed Codex agent limit. Run the relevant checks above and report the commands actually run and any missing validation. Follow [the coding guidelines](coding-guidelines.md) for testing expectations.

For GRAIT source changes, use `npm run validate:local` for repository checks. Add `-- --pack` when the package contents or distribution change. This also runs `npm pack --dry-run --ignore-scripts`. For direct invocation from the source directory, run `node scripts/validate-local.mjs` with the same optional `--pack` flag. Each check reports its result and a private log path. The diagnostics directory also holds a writable npm cache and npm logs. Remove the directory when finished with those logs. Focused test verification and full CI run separately as required by the workflow.

## Git distribution policy (Milestone 1)

[Milestone 1: Deliver workflow setup CLI](https://github.com/rodush/grait/milestone/1) establishes the move from a copied repository template to a versioned installer and runtime package. The package exposes a prebuilt `grait` executable under `dist/cli.mjs`. Its initial interface provides `--help` and `--version`; installation and ongoing workflow subcommands are delivered by the remaining scoped milestone issues.

### Install directly from Git

Support installation and execution from a remote Git revision without publishing to the npm registry. A development branch may be used to explore bleeding-edge changes; document full commit SHAs for reproducible trials and record the resolved revision in installation metadata. A branch name alone is not an immutable version. npm supports a commit suffix in [Git package references](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#git-urls-as-dependencies).

Install and inspect a selected revision from any working directory:

```sh
npm exec --yes --allow-git=all --ignore-scripts \
  --package='git+https://github.com/rodush/grait.git#COMMIT_SHA' -- grait --help
```

Replace `COMMIT_SHA` with the selected full 40-character revision. The package requires Node.js 24 or newer and npm 11.10.0 or newer. Its initial executable uses only Node built-ins and requires no runtime npm dependencies. The installer and ongoing runtime must resolve their implementation and bundled templates from the installed package, independently of the target repository's directory layout. The application must not need GRAIT's source checkout, npm manifest, lockfile, development dependencies, or copied implementation scripts.

### Commit the runnable distribution

Run `npm run bundle` to generate ready-to-run CLI code under `dist/` and commit it alongside its source changes in GRAIT's own repository. The committed distribution is intentional executable output, similar to the distribution model of JavaScript GitHub Actions. Consumers must not need a local compiler, bundler, or GRAIT development dependencies.

Edit source and canonical templates first, then regenerate distribution output. Do not patch generated runtime files independently. The package explicitly allowlists `dist/` and `LICENSE`; npm also includes its standard package metadata and README. Source, tooling tests, development configuration, and private state are excluded. The development-only esbuild tool compiles one minified Node.js ESM executable, `dist/cli.mjs`, embedding the runtime helpers, policy text, and package version. The same executable dispatches subprocess adapters and exports the committed-snapshot verifier without running CLI commands when imported. It runs without sibling files or package metadata. Development tests, fixtures, and build dependencies are excluded. Generated minified output is excluded from formatting and verified by `bundle:check`. Make runtime dependencies explicit; do not rely on dependencies available only in the developer's checkout. Node.js and any other runtime prerequisites remain requirements and must be documented separately.

Distribute the committed `dist/` files through remote Git revisions and the canonical registry publication jobs. Keep credentials, setup journals, and target-project configuration out of `dist/`. npm packages the staged directory during registry publication. Keep any local pack checks in dry-run mode and keep archives out of Git.

### Decide and prepare a package release

Release a new package version in the same PR whenever a change affects the shipped CLI, its public behavior, or the artifacts it installs. Check which templates and policies the bundle ships or uses to generate installed files. Source-only work, such as tests or development guidance that leaves the distribution and installed artifacts unchanged, uses **No release needed** with a reason.

The primary contributor chooses the version and explains the bump in the PR’s **Package release** section. When a PR contains several changes, choose the bump for the most significant change.

| Bump  | When to use it                                                                                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Patch | A backward-compatible fix to shipped behavior. For example, correct an incorrect diagnostic while keeping the command’s existing interface.                                                 |
| Minor | A backward-compatible addition such as a new CLI flag. While GRAIT is below 1.0, use a minor bump for incompatible changes to the public contract and explain how affected users can adapt. |
| Major | An incompatible change to the stable public contract from 1.0 onward. For example, remove an existing CLI flag or change a documented output format that scripts depend on.                 |

[Semantic Versioning 2.0.0](https://semver.org/)

In the same PR, update `package.json` and `package-lock.json`, regenerate the committed bundle, and verify the version and package contents. The commands below show a minor release. Use the bump you selected instead.

```sh
npm version minor --no-git-tag-version --ignore-scripts
npm run bundle
npm run bundle:check
node dist/cli.mjs --version
npm pack --dry-run --ignore-scripts
```

Check that the two manifests and the executable report the chosen version. Review the packed file list and include the manifest and bundle changes in the PR. The existing publication workflow publishes the new version after a maintainer merges and validation passes on `main`.

### Publish the prebuilt package to GitHub Packages

Once a maintainer merges the PR, the canonical `rodush/grait` `main` push runs the full validation job on the merge commit. The publishing job then checks out that SHA, uses its `GITHUB_TOKEN` with `packages: write`, and publishes `@rodush/grait` with the reviewed manifest version and full source SHA. Each release gets its own npm dist-tag, such as `release-0.2.0`, so validation for different versions can finish in any order. Consumers select an exact version. Unchanged versions and already-published releases skip cleanly. If publishing fails, inspect the job and rerun it on the release commit.

After the first successful publish, confirm Public visibility in the package settings and change it to Public if GitHub initialized the package as Private. Record the publish run URL, version, and source SHA. [GRAIT package](https://github.com/rodush/grait/pkgs/npm/grait) · [GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)

Use a fresh npm prefix to smoke-test the published version with lifecycle scripts disabled. Follow the [registry sign-in instructions](installation.md#install-from-github-packages) first.

```sh
GRAIT_PREFIX=$(mktemp -d)
npm install --global --prefix "$GRAIT_PREFIX" --ignore-scripts @rodush/grait@VERSION
"$GRAIT_PREFIX/bin/grait" --version
```

Confirm the reported version and compare the installed manifest’s source SHA with the SHA in the publication run. Keep npm signed in and run `"$GRAIT_PREFIX/bin/grait" init --plan` from an integration branch in a disposable target repository. Check the preview against the same SHA. Apply setup in that repository using the [guided configuration](installation.md#guided-configuration), then confirm that `.grait/installation.json` and `.github/workflows/grait.yml` pin the same full SHA. Smoke-test [installation directly from Git](#install-directly-from-git) at the release SHA too.

### Publish the prebuilt package to the public npm registry

The **Publish to npm** job in `ci.yml` runs independently of **Publish to GitHub Packages** after successful validation of the same canonical `main` push. It archives the committed package and records that commit SHA as `graitSourceRevision`. It publishes publicly with npm Trusted Publishing and package provenance. Both jobs check the exact version on their own registry. On failure, rerun the failed job on the original release commit. A successful publish to either registry leaves the other job eligible to publish its copy.

For the first npm release, a maintainer who controls the `@rodush` npm scope must set up Trusted Publishing:

1. Sign in to the public npm registry with an npm account that has 2FA enabled. If the package does not exist, run the following from the root of a clean, reviewed GRAIT checkout with npm 12.2.2. This creates npm's public `0.0.0-stage` placeholder. Leave the staged version unapproved so the validated workflow can publish the first actual release with provenance. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)

   ```sh
   GRAIT_NPM_BOOTSTRAP=$(mktemp -d)
   export NPM_CONFIG_USERCONFIG="$GRAIT_NPM_BOOTSTRAP/user.npmrc"
   export NPM_CONFIG_GLOBALCONFIG="$GRAIT_NPM_BOOTSTRAP/global.npmrc"
   npm login --registry=https://registry.npmjs.org
   npm stage publish --access=public --ignore-scripts --registry=https://registry.npmjs.org
   ```

   Remove the temporary npm configuration when done and close the shell if you exported these settings there.

2. In the package settings on npmjs.com, add a GitHub Actions trusted publisher. Enter `rodush` for the owner, `grait` for the repository, and `ci.yml` for the workflow file. Leave the environment field empty and enable the `npm publish` action. npm recommends staged publishing for an additional approval with 2FA. This workflow publishes directly after validation of the maintainer-approved merge, so it requires the direct publish permission. The workflow uses OIDC without a stored npm token. npm requires the first successful Trusted Publishing run within two days of configuration. [Configure npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/#configuring-trusted-publishing)
3. After configuring the trusted publisher, merge the validated PR that includes the version bump and rebuilt CLI. Follow the [package release procedure](#decide-and-prepare-a-package-release). If the first attempt ran before npm was configured, rerun that commit's failed **Publish to npm** job. After a successful publish, reject the unused bootstrap submission in npm's Staged Packages view.

Confirm the exact version on npmjs.com, open its provenance information, and compare the build and source commit with the successful workflow run. Then run the public npm smoke test with a disposable prefix and clean npm configs from an integration branch in a disposable target repository:

```sh
GRAIT_NPM_SMOKE=$(mktemp -d)
export NPM_CONFIG_USERCONFIG="$GRAIT_NPM_SMOKE/user.npmrc"
export NPM_CONFIG_GLOBALCONFIG="$GRAIT_NPM_SMOKE/global.npmrc"
unset NODE_AUTH_TOKEN NPM_TOKEN
npm install --global --prefix "$GRAIT_NPM_SMOKE/prefix" --ignore-scripts @rodush/grait@VERSION
"$GRAIT_NPM_SMOKE/prefix/bin/grait" --version
"$GRAIT_NPM_SMOKE/prefix/bin/grait" init --plan
```

Replace `VERSION` with the published version. Confirm the preview's source SHA and workflow pin and verify that the target checkout remains clean. [Public npm installation](installation.md#install-from-the-public-npm-registry)

### Bundle explicitly; do not build on the user's machine

Use the explicit developer command `npm run bundle`; CI runs `npm run bundle:check` to reject changed, missing, or unexpected distribution files without modifying them. Preserve `ignore-scripts=true` and support Git installation with scripts disabled. Do not rely on `prepare`, `prepack`, or installation lifecycle hooks to build the consumer's package.

There is an additional npm Git-installation constraint: a root script named `build` can trigger package preparation even when artifacts are already committed. The [npm Git dependency documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#git-urls-as-dependencies) lists `build`, `prepare`, `prepack`, `preinstall`, `install`, `postinstall`, and `workspaces` as preparation triggers. Keep these out of the Git-installable package manifest for the prebuilt distribution approach. If introducing a workspace layout or changing packaging, re-evaluate and test the no-consumer-build guarantee explicitly.

### Validate the artifact boundary

The CLI distribution acceptance tests inspect the package allowlist with `npm pack --dry-run` (without creating an archive), run the allowlisted artifact from an isolated directory without development dependencies, and check deterministic generation and stale-output rejection. CI also checks distribution freshness. The complete migration additionally requires:

- Regenerate `dist/` using locked development dependencies and deterministic output. Fail on tracked differences, missing files, or unexpected untracked generated files. Source and committed artifacts must agree.
- Inspect the files included by Git installation to verify the executable, policy templates, and runtime assets are included while development scaffolding, temporary state, and secrets are excluded.
- Install from a remote Git revision and smoke-test with scripts disabled in an isolated environment without access to the development checkout or its `node_modules`.
- Verify that the selected commit's committed artifacts run without consumer-side preparation and that installation metadata records the resolved revision.
- Test both installation and ongoing runtime commands from another working directory. Verify that only intended durable workflow artifacts enter the target repository and that application manifests, existing instructions, and application CI are preserved.

Installation metadata and application adoption checks belong to the remaining milestone issues. A release candidate also needs a remote Git SHA smoke test of its exact pushed head with scripts disabled. Keep quick source-based development separate from distribution acceptance: a successful linked or source-checkout run is insufficient evidence that a Git-installed package works.

## Application development in adopting projects

When choosing an application stack, document its runtime versions, command working directories, install, build, test, lint, and local-run commands under `docs/project/` and link that reference from `AGENTS.md`. Configure the corresponding TDD runner. Existing applications should retain and link their established documentation. The inherited GRAIT npm package does not establish the application stack.

GRAIT's checks validate the automation. Application behavior requires the application's own checks. For changes affecting both, run both sets of relevant checks and report their results separately. Preserve required repository-wide CI checks.

For installing and operating GRAIT rather than modifying it, see [installation](installation.md) and [the setup reference](setup.md).
