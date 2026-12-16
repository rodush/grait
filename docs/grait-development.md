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

Each source validation job installs locked dependencies, builds the CLI once, and installs the resulting archive in an isolated npm prefix to exercise the packaged CLI. GitHub Actions runs repository policy, formatting, Markdown lint, and `npm test` in a native `parallel` group and waits for all four steps to succeed. The test suite runs up to three test files in isolated processes. Literal npm commands let legacy migration identify the scripts invoked by source CI. On canonical `main` pushes, both registry jobs wait for validation and consume its tested archive.

The installed GRAIT workflow uses one validation command after checkout and runtime setup. Application CI remains configured in the adopting repository.

## CLI entry points

The orchestrator and GitHub publisher have two supported entry points to the same CLI. Choose by repository:

- In a `rodush/grait` checkout, use `npm run orchestrator -- <cmd>` and `npm run github -- <cmd>`. These run the checkout's source scripts and work on a fresh clone without a global `grait`. <!-- cli-form: exception -->
- In a repository that adopts GRAIT, use `grait orchestrator <cmd>` and `grait github <cmd>`. That workspace has no GRAIT source scripts.

Shared docs and skills write each step in one form and rely on this rule; translate between `npm run <cli> -- <cmd>` and `grait <cli> <cmd>` for your repository. Where a file intentionally names the other form, add the marker text `cli-form: exception` on that line or the line before it, as `<!-- … -->` in prose or a `#` comment in shell blocks. `npm run check` fails on an unmarked mix in `docs/` or `automation/` Markdown and names the file and line.

### Credentialed commands in GRAIT self-development

In an issue worktree, `npm run` executes the story branch's scripts, so a PR that changes the orchestrator or publisher would run its own unreviewed code with App credentials. Run the branch's scripts without credentials only to try out the change. Run every credentialed command from an up-to-date `main` checkout. This covers pushes, PR creation, review publication, thread replies, and ledger writes such as `verify`, `handoff`, `next`, `ready-pr`, and `sync`.

Commands that act on the issue branch (`github push`, `github pr`, `orchestrator verify`, `handoff`, and `next`) need the issue worktree as the working directory. Run them with `node` and the `main` checkout's scripts:

```sh
git -C <up-to-date-main> pull --ff-only
cd <issue-worktree> && node <up-to-date-main>/scripts/orchestrator.mjs verify --issue N --phase green
cd <issue-worktree> && node <up-to-date-main>/scripts/github.mjs push --issue N
```

`npm run` cannot replace this form because it changes the working directory to the package root that holds the scripts. From the issue worktree, the trusted scripts still check that the current branch is the claimed issue branch with a clean committed head. They also check the handoff owner in the ledger and the changed paths against the tester and implementer write scopes. The [freshness gate](operations.md#resume-review-after-a-push) refuses scripts from a checkout behind `main`. Commands without an issue branch, such as `status`, `claim`, `worktree`, `review`, `resume-review`, and `sync`, run from the coordinator's up-to-date `main` checkout in the usual form. Post PR thread replies through the writer identity using code from that checkout, not from the story branch.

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
| `npm run bundle`           | Compile the CLI into local `dist/` output                                    |
| `npm run bundle:check`     | Verify the local distribution matches source without modifying files         |
| `npm run validate:local`   | Run repository, bundle, formatting, and Markdown checks concurrently         |

Edit canonical sources first. Regenerate adapters after changing `automation/skills/`, `automation/agents.json`, or role profiles; edit `config/codex.toml` rather than its installed `.codex/config.toml` copy. Configure worker capacity through `maxConcurrentWorkers` in `workflow.config.json`; generation applies that value to the installed Codex agent limit. Run the relevant checks above and report the commands actually run and any missing validation. Follow [the coding guidelines](coding-guidelines.md) for testing expectations.

After `npm ci` and `npm run bundle`, use `npm run validate:local` for repository checks. Add `-- --pack` when the package contents or distribution change. This also runs `npm pack --dry-run --ignore-scripts`. For direct invocation from the source directory, run `node scripts/validate-local.mjs` with the same optional `--pack` flag. Each check reports its result and a private log path. The diagnostics directory also holds a writable npm cache and npm logs. Remove the directory when finished with those logs. Focused test verification and full CI run separately as required by the workflow.

## Package distribution

Each published version contains a prebuilt `grait` executable at `dist/cli.mjs`. Consumers install an [exact registry version](installation.md#choose-and-run-a-pinned-cli) with lifecycle scripts disabled. The installer records the full canonical source SHA. For CI-built releases, selecting a SHA or release tag requires a matching published version. Source revisions without a release can be built from their locked dependencies for local development.

Historical Git revisions containing `dist/cli.mjs` remain directly installable from Git. Use the full 40-character SHA to identify a specific revision. See the [historical Git pin command](installation.md#choose-and-run-a-pinned-cli).

The package allows the built CLI and license. npm also adds the manifest and README. The esbuild bundle embeds runtime helpers, policy text, and the package version in a single executable that runs independently of the source checkout. Keep development files and private state outside the shipped package.

### Decide and prepare a package release

Release a new package version in the same PR whenever a change affects the shipped CLI, its public behavior, or the artifacts it installs. Check which templates and policies the bundle ships or uses to generate installed files. Source-only work, such as tests or development guidance that leaves the distribution and installed artifacts unchanged, uses **No release needed** with a reason.

The primary contributor chooses the version and explains the bump in the PR’s **Package release** section. When a PR contains several changes, choose the bump for the most significant change.

| Bump  | When to use it                                                                                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Patch | A backward-compatible fix to shipped behavior. For example, correct an incorrect diagnostic while keeping the command’s existing interface.                                                 |
| Minor | A backward-compatible addition such as a new CLI flag. While GRAIT is below 1.0, use a minor bump for incompatible changes to the public contract and explain how affected users can adapt. |
| Major | An incompatible change to the stable public contract from 1.0 onward. For example, remove an existing CLI flag or change a documented output format that scripts depend on.                 |

[Semantic Versioning 2.0.0](https://semver.org/)

In the same PR, update `package.json` and `package-lock.json`, build the local bundle, and verify the version and package contents. The commands below show a minor release. Use the bump you selected instead.

```sh
npm version minor --no-git-tag-version --ignore-scripts
npm run bundle
npm run bundle:check
node dist/cli.mjs --version
npm pack --dry-run --ignore-scripts
```

Check that the two manifests and the executable report the chosen version. Review the packed file list and include the manifest changes in the PR. The existing publication workflow publishes the new version after a maintainer merges and validation passes on `main`.

### Publish the prebuilt package to GitHub Packages

After a maintainer merges the PR, the canonical `rodush/grait` `main` push validates the merge commit. The validation job builds once from locked dependencies, packs the executable with the full source SHA as `graitSourceRevision`, smoke-tests the tarball, and uploads it. The GitHub Packages job downloads that immutable artifact from the same run and publishes with its `GITHUB_TOKEN` and `packages: write`. Each release receives a version-specific registry tag such as `release-0.10.0`. Unchanged and already-published versions skip. To retry a distribution failure, rerun the failed job on the original release run while its build artifact is retained.

Use a fresh npm prefix to smoke-test the published version with lifecycle scripts disabled. Follow the [registry sign-in instructions](installation.md#install-from-github-packages) first.

```sh
GRAIT_PREFIX=$(mktemp -d)
npm install --global --prefix "$GRAIT_PREFIX" --ignore-scripts @rodush/grait@VERSION
"$GRAIT_PREFIX/bin/grait" --version
```

Confirm the reported version and compare the installed manifest’s source SHA with the SHA in the publication run. Keep npm signed in and run `"$GRAIT_PREFIX/bin/grait" init --plan` from an integration branch in a disposable target repository. Check the preview against the same SHA. Apply setup in that repository using the [guided configuration](installation.md#guided-configuration), then confirm that `.grait/installation.json` and `.github/workflows/grait.yml` pin the same full SHA. Confirm that neither the installation nor its generated workflow needs the source checkout.

### Publish the prebuilt package to the public npm registry

The **Publish to npm** job in `ci.yml` consumes the same tested archive independently of **Publish to GitHub Packages**. It uses npm Trusted Publishing with package provenance. Each job checks its own registry and can retry from the original run's archive if the other registry has already published.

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
3. After configuring the trusted publisher, merge the validated PR that includes the version bump. Follow the [package release procedure](#decide-and-prepare-a-package-release). If the first attempt ran before npm was configured, rerun that commit's failed **Publish to npm** job. After a successful publish, reject the unused bootstrap submission in npm's Staged Packages view.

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

### Validate the artifact boundary

Run `npm run bundle` explicitly before local package checks. The command writes ignored build output to `dist/`. Keep lifecycle scripts disabled for consumers. CI packs and tests the selected commit on both the PR merge and candidate checks, then publishes only from the canonical `main` push.

To inspect the archive locally from a clean source checkout, use:

```sh
npm ci
npm run bundle
node scripts/pack-package.mjs --revision="$(git rev-parse HEAD)" --output=/tmp/grait.tgz
tar -tzf /tmp/grait.tgz
```

The packaging script installs the tarball with lifecycle scripts disabled in a disposable prefix and checks `grait --version`. The installation and upgrade acceptance checks exercise verified source SHA previews, reject missing or inconsistent release evidence, and cover the historical Git transport.

## Application development in adopting projects

When choosing an application stack, document its runtime versions, command working directories, install, build, test, lint, and local-run commands under `docs/project/` and link that reference from `AGENTS.md`. Configure the corresponding TDD runner. Existing applications should retain and link their established documentation. The inherited GRAIT npm package does not establish the application stack.

GRAIT's checks validate the automation. Application behavior requires the application's own checks. For changes affecting both, run both sets of relevant checks and report their results separately. Preserve required repository-wide CI checks.

For installing and operating GRAIT rather than modifying it, see [installation](installation.md) and [the setup reference](setup.md).
