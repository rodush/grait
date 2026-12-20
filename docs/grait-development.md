# GRAIT development

Use this file when changing GRAIT's policy, automation scripts, reusable roles and skills, harness adapters, or tooling tests. It applies both to the template repository and to GRAIT tooling maintained inside an adopting project. For application features, use the application's own stack and command reference linked from `AGENTS.md`.

## Coding guidelines

On top of general [coding guidelines](./coding-guidelines.md), these are additional and specific to the GRAIT's programming language and ecosystem (JavaScript / NodeJS).

- Choose the newest stable version at least three days old, preserve `.npmrc` maturity settings, and never bypass the age gate.
- Prefer template string literals when creating strings with variables inside, instead of concatenation of the string.
  Example: DO - `This string includes ${variable} from the nearest scope`, DO NOT - "This string includes" + variable + " from the nearest scope".
- Define static values shared by GRAIT tooling modules in `scripts/lib/constants.mjs`, grouped by domain, such as the workflow configuration file name, repository artifact and workflow paths and harness skill and agent roots, source repository and package identifiers, npm registries, the GitHub URL, Git credential arguments, harnesses and their default, reasoning effort levels and defaults, publishing and workflow roles, worker roles, decision actions, review states, verdicts and the state each verdict records, GitHub pull request, check and commit status states, TDD stages, repository variables and their values (ruleset enforcement states, automation enabled values), Project setup states, setup directory names, the default CODEOWNERS text, top-level commands, internal runtime flags, shared CLI option names, setup error and exit codes, status checks, markers, configuration and installation schema versions, the execution mode, approved review-loop limits, write permission levels, installation provenance kinds, the assertion failure kind, and defaults. Build names, URLs and markers that several modules share (issue branches and directories, role names, skill paths, clone URLs, Git package specs, the Project binding marker and managed-policy markers) with the helpers in `scripts/lib/naming.mjs`. Build URLs and REST paths from these constants instead of embedding their values. Import them directly from `scripts/lib/constants.mjs` rather than repeating the literal; modules do not re-export or alias them. The shared GitHub client in `scripts/lib/github.mjs` owns the REST API URL and default request headers. Keep external tool flags (npm, Git, GitHub CLI), one-time messages and strings whose meaning is obvious from the surrounding code inline, even when duplicated. Declare other values reused within one module as named constants near the top of that module. Keep user-tunable settings in `workflow.config.json` and read them through the policy loader.
- Test files hold only test cases. Helper functions (fixtures, setup/teardown, builders, custom assertions) live in `tests/helpers/` and are imported; callbacks passed directly to the test runner are not helpers. Reuse a shared helper across helper modules instead of copying it.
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

The installed `grait` CLI is the single entry point for orchestrator and GitHub publisher commands, both in `rodush/grait` and in repositories that adopt GRAIT: `grait orchestrator <cmd>` and `grait github <cmd>`. Run commands that act on an issue branch, such as `verify`, `handoff`, `next`, `github push`, and `github pr`, from the issue worktree. Run queue and review commands from the coordinator checkout.

### Install or update `grait`

An adopting repository installs the release it pins; see [installation](installation.md#choose-and-run-a-pinned-cli). On a fresh clone of `rodush/grait` without a `grait`, install the version that `main` declares in its `package.json`. Name the version explicitly, because the npm `latest` tag can lag the newest release:

```sh
git fetch origin main
GRAIT_VERSION=$(git show origin/main:package.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
npm install --global --ignore-scripts @rodush/grait@$GRAIT_VERSION
grait --version
```

A newer version on `main` alone does not require an update: the installed `grait` keeps working until `main` raises its [minimum compatible CLI version](#when-to-raise-the-minimum-compatible-cli-version). If `grait` is refused as stale, run the install command from the refusal, or the commands above to install `main`'s version; see the [freshness gate](operations.md#resume-review-after-a-push).

If npm does not have the version yet, use [GitHub Packages](installation.md#install-from-github-packages) or build `main` locally. In a clean checkout of `rodush/grait` at the `main` tip. Every line ends with `&&`, so no step runs after a failure and nothing is installed globally unless the build succeeds. The first line stops before building when the checkout has uncommitted or untracked changes, so a modified tree is never packaged as `main`; it needs no network access. The refusal and warning for a stale CLI print the same commands.

```sh
[ -z "$(git status --porcelain)" ] || { echo "The checkout has uncommitted or untracked changes; commit, stash, or remove them first" >&2; false; } &&
npm ci &&
npm run bundle &&
node scripts/pack-package.mjs --revision=$(git rev-parse HEAD) --output=dist/grait.tgz &&
npm install --global --ignore-scripts ./dist/grait.tgz
```

### Trying out branch code

In a `rodush/grait` checkout, `npm run` executes the checked-out branch's scripts. In an issue worktree that is unreviewed code, so use this form only to try out a change, without credentials. Never use it for workflow steps such as claims, verification, pushes, PR creation, or review publication.

```sh
# cli-form: exception
npm run orchestrator -- --help
# cli-form: exception
npm run github -- --help
```

<!-- cli-form: exception -->

`npm run check` fails on an `npm run orchestrator` or `npm run github` command in `docs/` or `automation/` Markdown, `AGENTS.md`, `CONTRIBUTING.md`, or a generated role definition, naming the file and line. Mark an intentional exception with `cli-form: exception` on the same line or the line before it, as an HTML comment in prose or a `#` comment in shell blocks.

## Runtime and commands

GRAIT tooling uses Node.js 24 and the npm version recorded in its tooling `package.json`. This runtime supports the automation; the application may use any language. `.npmrc` keeps dependency install scripts disabled and requires package maturity.

Run commands from the tooling package directory, which is the repository root in the unmodified template. When integrating into an existing npm application, document any renamed tooling scripts and their working directory instead of replacing the application's scripts.

| Command                    | Purpose                                                                      |
| -------------------------- | ---------------------------------------------------------------------------- |
| `npm ci`                   | Install locked tooling dependencies                                          |
| `npm run check`            | Check configuration, workflow policy, documentation links, and harness drift |
| `npm test`                 | Run GRAIT automation tests under `tests/*.test.mjs`                          |
| `npm run test:coverage`    | Run the same tests and report coverage of `scripts/`                         |
| `npm run format:check`     | Check repository formatting                                                  |
| `npm run lint:md`          | Check Markdown                                                               |
| `npm run harness:generate` | Regenerate native adapters after canonical source changes                    |
| `npm run bundle`           | Compile the CLI into local `dist/` output                                    |
| `npm run bundle:check`     | Verify the local distribution matches source without modifying files         |
| `npm run validate:local`   | Run repository, bundle, formatting, and Markdown checks concurrently         |

Edit canonical sources first. Regenerate adapters after changing `automation/skills/`, `automation/agents.json`, or role profiles; edit `config/codex.toml` rather than its installed `.codex/config.toml` copy. Configure worker capacity through `maxConcurrentWorkers` in `workflow.config.json`; generation applies that value to the installed Codex agent limit. Run the relevant checks above and report the commands actually run and any missing validation. Follow [the coding guidelines](coding-guidelines.md) for testing expectations.

GRAIT's own [TDD](tdd.md) verification runs `tdd.runner` from `workflow.config.json`: the install step builds the bundle, then Node's test runner with GRAIT's JSON reporter runs the changed test files. The verifier caps one runner command at 600 seconds. A selection of all test files took about 376 seconds on 4 cores with Node 24.22.1 (measured on `fb88551`), so a change touching nearly every test file leaves limited margin. Split such a change or speed up the suite first.

After `npm ci` and `npm run bundle`, use `npm run validate:local` for repository checks. Add `-- --pack` when the package contents or distribution change. This also runs `npm pack --dry-run --ignore-scripts`. For direct invocation from the source directory, run `node scripts/validate-local.mjs` with the same optional `--pack` flag. Each check reports its result and a private log path. The diagnostics directory also holds a writable npm cache and npm logs. Remove the directory when finished with those logs. Focused test verification and full CI run separately as required by the workflow.

## Test coverage

`npm run test:coverage` runs the same test files as `npm test`, with the same isolation and concurrency, and prints Node's built-in coverage report for `scripts/`: line, branch, and function percentages per file and in the `all files` row. It adds no dependencies and enforces no threshold, though a failing test fails the command. CI runs it in a separate step on pull requests, after the required checks in the parallel group.

Read the numbers with these limits in mind:

- Node processes spawned by the tests are included when they inherit `NODE_V8_COVERAGE` and load files from this checkout's `scripts/`. Scripts copied into a temporary directory are not.
- Execution of the bundled `dist/cli.mjs` is not attributed to `scripts/`, so behavior exercised only through the bundle counts as uncovered or is missing from the report.
- A file under `scripts/` that no test loads is absent from the report and from the totals. Deleting the only tests that load a poorly covered file can therefore raise the totals.
- The numbers can vary between runs of the same commit. Two runs on Node.js 24.22.1 differed by 0.02 points in total lines, 0.07 in total branches, and 0 in functions. The only file that changed was `scripts/lib/setup-state.mjs` (0.34 points in lines, 1.18 in branches), where the malformed-checkpoint error in `acquire()` was reported as covered once although no test reaches it. Node merges V8 block ranges from the separate test processes imprecisely and can report unexecuted lines as covered. What made the merge differ between these two runs was not isolated. Confirm a small change with a focused test before treating it as a gain or regression.

### Compare a branch against its base

Run the command on the branch and on its merge base, with the same Node.js version. Some tests execute the bundle, so build it with `npm run bundle` in each checkout first. From a clean branch checkout:

```sh
GRAIT_BASE=$(mktemp -d)
git worktree add --detach "$GRAIT_BASE/tree" "$(git merge-base origin/main HEAD)"
npm run bundle && npm run test:coverage
(cd "$GRAIT_BASE/tree" && npm ci && npm run bundle && npm run test:coverage)
git worktree remove --force "$GRAIT_BASE/tree"
```

If the base predates the `test:coverage` script, copy that script into the base checkout's `package.json` first.

Compare the `all files` rows, then compare which files are listed. For each file under `scripts/` that exists on both commits but is listed only for the base, the branch has lost all measured coverage of that file: report it as dropping to 0% instead of relying on the branch total. Percentages are also weighted by the loaded files, so check the per-file rows for the code the change touches.

## Package distribution

Each published version contains a prebuilt `grait` executable at `dist/cli.mjs`. Consumers install an [exact registry version](installation.md#choose-and-run-a-pinned-cli) with lifecycle scripts disabled. The installer records the full canonical source SHA. For CI-built releases, selecting a SHA or release tag requires a matching published version. Source revisions without a release can be built from their locked dependencies for local development.

Historical Git revisions containing `dist/cli.mjs` remain directly installable from Git. Use the full 40-character SHA to identify a specific revision. See the [historical Git pin command](installation.md#choose-and-run-a-pinned-cli).

The package allows the built CLI and license. npm also adds the manifest and README. The esbuild bundle embeds runtime helpers, policy text, and the package version in a single executable that runs independently of the source checkout. Keep development files and private state outside the shipped package.

### Decide and prepare a package release

Release a new package version in the same PR whenever a change affects the shipped CLI, its public behavior, or the artifacts it installs. Check which templates and policies the bundle ships or uses to generate installed files. Source-only work, such as tests or development guidance that leaves the distribution and installed artifacts unchanged, uses **No release needed** with a reason.

The [freshness gate](operations.md) accepts a released `grait` in this repository by its version and source revision, so the same version must mean the same GRAIT behavior. `npm run check`, which both required CI checks run, enforces this. It also fails when `graitMinCliVersion` in `package.json` is missing, is not a plain `X.Y.Z` string, or is higher than the candidate's package version, because merging that would lock out every packaged CLI. It also fails when the minimum is numerically lower than the one on `main` (`0.9.0` is lower than `0.10.0`), and the message names `graitMinCliVersion` and both values. The minimum only moves up: an equal or higher valid value passes, and a `main` without a minimum yet is not compared. There is no opt-out. It fetches `main` without credentials, finds the commit where `main` first had the candidate's package version, and fails when any of the following differs from that commit:

- the built `dist/cli.mjs`, or the locked version of a package compiled into it
- `automation/policy/shared.md`
- `automation/skills/` or `automation/agents.json`
- the generated harness adapters, including changes caused only by role profiles in `workflow.config.json`

There is no opt-out. Behavior changes are usually minor bumps, and behavior-preserving changes such as refactors are at least a patch. Docs-only chores that change none of the above pass without a bump. A version that differs from the one on `main` must be higher in numeric major.minor.patch, so a lower version or a prerelease of the current version fails. The check applies to `rodush/grait`, identified by `GITHUB_REPOSITORY` in Actions and by the `origin` remote locally; without either, by `controllerRepository` and the package name. The check needs network access to `rodush/grait` or to an `origin` with the full `main` history.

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

Every bump PR also adds the version's entry to the [changelog](changelog.md), which tells adopters what changes when they install or upgrade. Describe each change in a JSON notes file, which does not need to be committed:

```json
[
  {
    "audience": "adopter",
    "summary": "`grait upgrade` now requires Node.js 26.",
    "action": "Upgrade Node.js to 26 before upgrading GRAIT."
  },
  { "audience": "internal", "summary": "Split the upgrade planner into two modules." }
]
```

Mark a note `adopter` when it changes CLI commands, flags or defaults, generated or installed files and workflows, validation checks, or installation or upgrade requirements. Summarize the observable effect of a fix, and call out breaking changes, migration steps and compatibility requirements. `action` is optional. Source-only refactors, tests and CI changes are `internal` and are left out of the entry. A bump with only internal notes gets an entry stating that no action is needed. Summaries and actions are single lines of Markdown, rendered verbatim.

After bumping the version, render the entry from the checkout root, then review and commit `docs/changelog.md`:

```sh
node scripts/changelog.mjs /tmp/grait-notes.json
```

The script takes the version from `package.json` and writes nothing while that version equals the one on `main`. Rerunning it with corrected notes replaces that version's section. Publication and publish retries never write the changelog. `npm run check` fails when a bumped version has no non-empty entry, when a version has more than one entry, and when a PR without a bump adds an entry for a version that `main`'s changelog lacks. The reviewer checks the entry's accuracy against the diff.

### When to raise the minimum compatible CLI version

`graitMinCliVersion` in `package.json` is the oldest packaged `grait` that may run workflow commands in `rodush/grait`. Choosing it is separate from choosing the SemVer bump. For each change, answer: can an older CLI safely keep working in this repository after this merges?

- Raise the minimum when the answer is no, for example for a ledger format change, a new or fixed safety gate, or a changed state transition. Set it to the version released by the same PR. A patch that fixes a gate can require it.
- Leave it unchanged when an older CLI still does the right thing, including for most new commands, docs, and skill wording. If the change touches the ledger, gates, or state transitions, explain in the PR why that is safe.

For work in `rodush/grait`, these rules supplement the project-agnostic role instructions:

- Triage records the answer and its reason on the issue.
- The implementer chooses the SemVer bump as usual and, separately, raises the minimum when the answer is no. Check triage's answer against the diff and state the result in the PR, as the PR template asks.
- The reviewer checks the answer against the diff. A ledger, gate, or state-transition change that neither raises the minimum nor explains why that is safe is a finding.
- The fixer rechecks the answer when a fix touches the ledger, gates, or state transitions.

A raised minimum takes effect on merge, with no grace period, and npm publishes that version only after validation passes on `main`. During this publication window, contributors build and install `main` with the [registry-free commands](#install-or-update-grait), which the refusal also prints. CLIs up to 0.13.1 predate the field and still require `main`'s package version.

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
