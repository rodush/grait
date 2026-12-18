# Installation and configuration

Install GRAIT into a new or existing GitHub application repository with the prebuilt CLI from the public npm registry, GitHub Packages, or a historical Git commit with a prebuilt bundle. One user-owned host runs the local harness. GitHub supplies issues, a Project, PRs, reviews, and deterministic CI.

## Host prerequisites

- Git, Node.js 24 or newer, npm 11.10.0 or newer, and a POSIX-compatible shell for the examples below. GitHub CLI (`gh`) manages GitHub access. Sign in with `gh auth login` before applying setup.
- One supported native harness with an eligible account. Use Codex CLI, Claude Code, or GitHub Copilot CLI. See [subscription authentication](setup.md#subscription-authentication).
- Administration access to the target GitHub repository for provisioning. The account that operates the queue also needs write access to the bound GitHub Project. See [ownership and access](#ownership-and-access).

Node.js and npm run the prebuilt CLI on the host. The application needs no GRAIT source checkout, npm manifest, GRAIT development dependencies, or local build.

**Edit outside GRAIT's blocks.** The shared files `CLAUDE.md`, `.github/copilot-instructions.md`, and `.codex/config.toml` mix GRAIT-managed blocks with your own text. `grait upgrade` and `grait harness switch` overwrite the managed blocks and keep the text outside them, so put your own instructions and settings there, or in files GRAIT does not generate.

**Never edit the `grait-*` files.** The generated files, the skill and role files, are named `grait-*`: `.claude/skills/grait-*`, `.claude/agents/grait-*`, `.agents/skills/grait-*`, `.codex/agents/grait-*`, `.github/skills/grait-*`, and `.github/agents/grait-*`. `grait upgrade` and `grait harness switch` regenerate them in full, so any change to them is lost and not preserved. Put customizations in separate files: `AGENTS.md`, text outside the managed block of `CLAUDE.md`, or your own skills. A packaged installation has no `automation/` source directory to edit instead.

## New repository

Create a regular GitHub repository and give it an initial default-branch commit. For example, choose your repository name and visibility, then run these commands from the parent directory:

```sh
gh repo create OWNER/REPOSITORY --private --clone --add-readme
cd REPOSITORY
```

Continue with [guided configuration](#guided-configuration) from the new checkout.

## Existing repository

Clone the target repository or update a clean checkout of its default branch. Keep its application manifests, CI, and instructions in place. Continue with [guided configuration](#guided-configuration). If it was created from the GRAIT template, follow [packaged migration](#existing-template-based-repository).

## Install from the public npm registry

Choose an exact published version on [npmjs.com](https://www.npmjs.com/package/@rodush/grait). With npm's default registry configuration, the installation and setup preview work without a package-download token.

```sh
npm install --global --ignore-scripts @rodush/grait@VERSION
grait --version
node -p 'require(process.argv[1]).graitSourceRevision' "$(npm root --global)/@rodush/grait/package.json"
```

Replace `VERSION` with the selected release and confirm that `grait --version` reports it. Compare the manifest's full source SHA with the source commit shown under Provenance on the npm release page. If you previously configured the `@rodush` scope for GitHub Packages, start with a clean npm user config for the public install.

In the target checkout, create an integration branch and run `grait init --plan` for a new installation or `grait upgrade --plan` for an existing packaged installation. GRAIT checks the exact published registry version and compares the installed executable with trusted bytes for that release. It verifies the recorded SHA against the canonical source manifest. Older releases use the executable tracked at that SHA. Confirm the preview shows the verified source SHA and the expected workflow package pin. GitHub authentication for configuring the target repository is separate. Continue with [guided configuration](#guided-configuration) or [upgrade the existing installation](#upgrade-an-existing-grait-installation).

## Install from GitHub Packages

Choose an exact version of `@rodush/grait` and use Node.js 24 or newer and npm 11.10.0 or newer. In GitHub, go to **Settings → Developer settings → Personal access tokens → Tokens (classic)**. Generate a **personal access token (classic)** with the `read:packages` scope from an account that can access the package. [GRAIT package](https://github.com/rodush/grait/pkgs/npm/grait) · [GitHub Packages authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry#authenticating-to-github-packages)

Run npm login to route the `@rodush` scope to GitHub Packages.

```sh
npm login --scope=@rodush --auth-type=legacy --registry=https://npm.pkg.github.com
```

- At `Username:`, enter your GitHub username.
- At `Password:`, paste the personal access token (classic).

For manual configuration, run `npm config get userconfig` and edit the reported file, normally `~/.npmrc`. Add these lines.

```ini
@rodush:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

For this option, make `NODE_AUTH_TOKEN` available to both npm and GRAIT in the current shell using your token. Keep credentials outside source control. npm skips the repository-local `.npmrc` during a global install. [npm configuration file reference](https://docs.npmjs.com/files/npmrc/)

Set `GRAIT_VERSION` to the exact version you chose. Check that the scope maps to `https://npm.pkg.github.com` and that npm can read the selected version. These checks display the registry and version.

```sh
GRAIT_VERSION=VERSION
npm config get @rodush:registry
npm view "@rodush/grait@$GRAIT_VERSION" version
npm install --global --ignore-scripts "@rodush/grait@$GRAIT_VERSION"
grait --version
```

Check that `grait --version` prints the selected version. Read the full source SHA from the installed package manifest. For an isolated installation, pass its `--prefix` to `npm root`.

```sh
GRAIT_PACKAGE_REVISION=$(node -p 'require(process.argv[1]).graitSourceRevision' \
  "$(npm root --global)/@rodush/grait/package.json")
printf '%s\n' "$GRAIT_PACKAGE_REVISION"
```

In the target checkout, create the integration branch and preview setup:

```sh
git switch -c chore/adopt-grait
grait init --plan
```

Keep npm authenticated to GitHub Packages when previewing and applying setup. `grait init` fetches a fresh copy of the exact package version with lifecycle scripts disabled to verify its provenance. It checks the installed version and executable against the public source files at the verified commit. Compare the target revision and validation workflow pin in the plan with `GRAIT_PACKAGE_REVISION`. Add `--show-diff` to inspect the proposed file contents. Continue with the [guided configuration](#guided-configuration) to review and apply the plan.

To [upgrade an existing installation](#upgrade-an-existing-grait-installation), run `grait upgrade --plan` in that repository's integration branch. Keep npm authenticated so GRAIT can verify the running package.

### Replace an older global install

The former unscoped `grait` package and the scoped `@rodush/grait` package use the same global command. If npm reports `EEXIST` for that executable, check whether the old package is installed in the selected prefix:

```sh
npm ls --global --depth=0 grait
```

If the output lists the old unscoped package, remove it with `npm uninstall --global grait` and retry the registry install or Git bootstrap. If you specified `--prefix PATH`, pass the same prefix to both npm commands. To keep both installs, use a separate npm prefix and invoke the desired executable by its full path.

### Install in another GitHub Actions repository

The consuming workflow job needs `packages: read` and its own repository's `GITHUB_TOKEN`. If package settings restrict Actions access, add the consuming repository under **Manage Actions access** and grant **Read**. [GitHub package access settings](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#ensuring-github-actions-access-to-your-package)

Use the following npm configuration, with the token referenced through an environment variable. Keep actual tokens outside source control.

```ini
@rodush:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

The `registry-url` and `scope` inputs below put this configuration in the runner’s npm user config. Also supply `NODE_AUTH_TOKEN` to any step that runs `grait init` so it can verify the published package. Replace `VERSION` with the exact package version.

```yaml
jobs:
  verify-grait:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: read
    steps:
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: "24"
          registry-url: "https://npm.pkg.github.com"
          scope: "@rodush"
      - run: |
          npm install --global --ignore-scripts @rodush/grait@VERSION
          grait --version
        env:
          NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

## Guided configuration

1. Install the CLI globally from the [public npm registry](#install-from-the-public-npm-registry), [GitHub Packages](#install-from-github-packages), or Git, then create an integration branch in the target checkout.
2. Run GRAIT init and review its plan. Complete the GitHub approvals when prompted.
3. Commit the generated files together, push the integration branch, and open a configuration PR into the default branch.
4. Have the configuration PR merged and wait for GRAIT validation on the current default-branch head (e.g. `main`).
5. Update your checkout to the default branch and activate GRAIT.

**Always use a configuration PR!**\
A direct push of the setup commit to the default branch blocks activation even when GitHub allows the push.

To copy a verified published package to a global npm prefix, use the exact version in the command below. Replace `VERSION` with that release.

```sh
npm exec --yes --ignore-scripts --package="@rodush/grait@VERSION" -- grait install-global
```

For a historical Git package, use the [pinned CLI function](#choose-and-run-a-pinned-cli) to run `grait install-global` from its full SHA. If you use `grait install-global --prefix PATH`, put that prefix's executable directory on `PATH`. Bare `grait init` uses the installed package's verified immutable SHA.

In a clean target checkout, create the integration branch and preview the plan:

```sh
git switch -c chore/adopt-grait
grait init --plan
```

The plan shows the target repository, harness, maintainers, Project, and publishing Apps along with the target version, Git revision, validation workflow pin, and paths grouped by whether they are added, changed, or removed. Add `--show-diff` when previewing or applying to include the full artifact patch. When a fork and upstream are both plausible, select the target with `--repo OWNER/REPOSITORY`. Choose `--harness codex`, `--harness claude`, or `--harness copilot` to override the harness. Use `--maintainers LOGIN,LOGIN` to propose human owners and `--project-owner LOGIN --project-number N` to bind an existing Project. Use `--revision SHA` or `--revision vX.X.X` to preview and apply a selected package. A 12-character SHA prefix is also supported. Use `--cwd PATH` before `init` to target another checkout.

The preview does not provision resources or write the target. Apply the plan by running:

```sh
grait init
```

For scripted use, pass the CLI's `--yes` after `grait init` to confirm the displayed plan and any explicit maintainer selection. GitHub App registration and installation still require human approval. On an SSH host, see [remote approval and recovery](#resume-remote-hosts-and-credentials) for `--no-browser`. Scripts can also use the [pinned CLI](#choose-and-run-a-pinned-cli).

The installer reuses confirmed setup answers, verified writer and reviewer Apps, and the recorded Project on retry. It stages provisioning privately and then applies the generated harness instructions, `workflow.config.json`, human CODEOWNERS, `.github/workflows/grait.yml`, and `.grait/installation.json` together. Publishing keys and recovery state stay under private Git metadata. Preserve the metadata and retry from the same checkout after an interruption. A bare retry uses the original verified revision saved with the setup answers. The CLI gives a recovery command if it cannot read verified provenance.

Run `grait validate`, review and commit the configuration together, then push the integration branch and open a configuration PR. Run your application checks alongside the generated **GRAIT configuration validation** check. Review `maxReady` in `workflow.config.json` before committing. It defaults to five, and matching your harness's maximum concurrent workers or subagents is a reasonable starting point. See [Ready queue capacity](setup.md#configure-ready-queue-capacity).

Once a human merges the configuration PR and GRAIT validation succeeds on the current default-branch head, switch to that branch, pull the merge, and run:

```sh
grait activate
```

Activation verifies the human merge, exact artifacts at the merge commit and current default-branch head, current CI, Project access, human CODEOWNERS, and both App installations. If the installation record reached the default branch by direct push, follow [direct-push recovery](#recover-a-direct-push-of-the-installation-record). The generated workflow runs `grait validate` for GRAIT configuration and managed content. Keep your application checks and configure the application runner and write scopes in `workflow.config.json` before starting testable work. Once activated, run `grait orchestrator start` and follow [operations](operations.md).

If a ruleset prompt pauses, follow the displayed GitHub settings instructions and rerun the same command. The separate `--acknowledge-unenforced-rules` confirms an unenforced ruleset. Ordinary `--yes` confirms the installation plan. Human approval and merge remain required. If activation is interrupted, it reports the active step and releases its local lock on Ctrl+C. Rerun `grait activate` to check the saved decision and remote settings. A retry can recover a private lock whose owner has stopped and leaves a lock held by a live process in place. If previously active rules cannot be verified, activation pauses automation while you reconcile them.

### Recover a direct push of the installation record

If activation reports **A configuration PR containing the installation record must be merged to the default branch by a human before activation**, check the record path and commit shown by the diagnostic. A later PR can list `.grait/installation.json` in its diff while the file is already identical on the default branch. The merge then leaves the record unchanged, and the earlier direct push remains the last commit that changed it.

If setup was pushed directly and your current repository rules permit the reviewed revert, use two configuration PRs:

1. Update the default branch and create a revert branch. Revert the direct setup commit and inspect the diff, especially if the commit includes other changes. Open a PR for the focused revert and have a human merge it.
2. Start a new integration branch from the updated default branch. Reapply the original generated setup files from the direct setup commit, accounting for any intentional intervening edits. Open a configuration PR and have a human merge it.
3. Wait for GRAIT validation on the current default-branch head, update the local checkout, and rerun `grait activate`.

The revert temporarily removes tracked setup files introduced by the direct push, which may include the generated validation workflow. Plan the two PRs when that gap is acceptable and the repository's current merge rules permit it. Keep the existing Apps, Project binding, and private setup state throughout. Reapplying the original artifacts leaves `.grait/installation.json` intact and preserves Git history.

## Choose and run a pinned CLI

For scripted setup, migration, or upgrade, choose an exact published version and its full source SHA. Set both in the shell that runs the commands. Use the same values when you preview, apply, and activate.

```sh
GRAIT_VERSION=VERSION
GRAIT_REVISION=FULL_SOURCE_SHA
grait() {
  npm exec --yes --ignore-scripts --registry=https://registry.npmjs.org \
    --@rodush:registry=https://registry.npmjs.org \
    --package="@rodush/grait@$GRAIT_VERSION" -- grait "$@"
}
grait --version
```

npm caches the prebuilt archive and skips lifecycle scripts. GRAIT verifies the executable against the exact release and records its full source SHA in `.grait/installation.json`. New workflows use the exact public package version and verify that SHA. A SHA or tag for a new revision can only be used after its matching public package version is published.

For a historical revision containing the bundled executable, use this function with its full SHA:

```sh
GRAIT_REVISION=FULL_HISTORICAL_SHA
grait() {
  npm exec --yes --allow-git=all --ignore-scripts \
    --package="git+https://github.com/rodush/grait.git#$GRAIT_REVISION" -- grait "$@"
}
```

To preview a scripted installation with the pinned CLI, run:

```sh
grait init --plan --repo OWNER/REPOSITORY --revision "$GRAIT_REVISION" \
  --harness codex --maintainers alice
```

Repeat without `--plan` to apply. Replace `alice` with the applying administrator's login. If you specify multiple maintainers, include that login in the comma-separated list. An existing Project must have a Status field with Backlog, Ready, In Progress, Review, and Done.

## Ownership and access

A contributor can run the read-only preview. Include its output, the target repository, the full GRAIT SHA, and the harness and Project choices in the integration proposal. An administrator repeats the preview and applies setup on an integration branch in a clone of the target repository. For a fork contribution, use the intended upstream in `--repo OWNER/REPOSITORY` when you prepare the plan. The upstream administrator applies setup against upstream, where the Apps, Project binding, and repository variables belong.

The runtime host needs the bound Project's write access and the publishing App keys. Keep the keys in the host's private Git metadata and share the plan through the PR.

## Existing template-based repository

### Recover the original template revision

Migration uses two full Git commit SHAs from the GRAIT repository. `--legacy-revision` takes the commit that supplied the original template files, which migration uses to identify stock files it can remove. `--revision` takes the reviewed destination CLI commit from [Choose and run a pinned CLI](#choose-and-run-a-pinned-cli).

Start in the adopting repository. GitHub can create a new root commit when it copies a template, even if the files and modes are identical. Find the imported snapshot in the adopting repository's first-parent history. If `git rev-parse --is-shallow-repository` reports `true`, first restore the history with `git fetch --unshallow origin`.

```sh
git log --first-parent --reverse --format='%H %s' HEAD
IMPORT_COMMIT=$(git rev-list --first-parent --max-parents=0 HEAD)
```

The second command selects the root commit. If GRAIT was imported after the repository was created, set `IMPORT_COMMIT` to the import commit shown in the log instead. Compare that commit's tree with the trees in canonical GRAIT history.

```sh
GRAIT_HISTORY=$(mktemp -d)
git clone --bare https://github.com/rodush/grait.git "$GRAIT_HISTORY"
IMPORT_TREE=$(git rev-parse "$IMPORT_COMMIT^{tree}")
git --git-dir="$GRAIT_HISTORY" log --all --format='%H %T' |
  awk -v tree="$IMPORT_TREE" '$2 == tree { print $1 }'
```

If the trees differ, compare several inherited files from the same import commit. Include `.github/workflows/ci.yml` when present. The example compares Git tree entries, including file modes and blob IDs. Use paths that were copied unchanged. If a file was customized in the import itself, replace that path with a different inherited file and compare the customized file separately against any candidate.

```sh
find_grait_candidates() (
  imported_files=$(git ls-tree -r "$IMPORT_COMMIT" -- "$@") || exit 1
  test -n "$imported_files" || exit 1
  git --git-dir="$GRAIT_HISTORY" log --all --format='%H' |
    while IFS= read -r candidate
    do
      candidate_files=$(git --git-dir="$GRAIT_HISTORY" ls-tree -r "$candidate" -- "$@") || exit 1
      if [ "$candidate_files" = "$imported_files" ]; then
        printf '%s\n' "$candidate"
      fi
    done
)

find_grait_candidates .github/workflows/ci.yml automation/agents.json \
  config/codex.toml scripts/setup.mjs scripts/lib/bootstrap.mjs
```

If several SHAs match, compare more inherited paths and look for the original revision in the setup PR or administrator's records. Even a full tree can belong to several commits. If no SHA matches, check the selected import commit and compare a different group of inherited files. For incomplete or rewritten history, use a clone or backup that still has the import snapshot and the corresponding canonical GRAIT history. If the evidence remains ambiguous or missing, resolve the original revision with the administrator before migration.

### Migrate a configured template to the pinned CLI

Stop the local orchestrator and create an integration branch with `git switch -c chore/migrate-grait`. Define [the pinned CLI](#choose-and-run-a-pinned-cli) with the reviewed destination version and SHA. Replace `FULL_TEMPLATE_SHA` with the verified canonical commit from the recovery steps.

```sh
TEMPLATE_REVISION=FULL_TEMPLATE_SHA
grait migrate --plan --revision "$GRAIT_REVISION" --legacy-revision "$TEMPLATE_REVISION"
```

The migration plan summarizes the target version, both revisions, the validation workflow pin, and the paths to add, change, or remove. Add `--show-diff` for the full patch. In the patch, a removal has a `--- a/PATH` header followed by `+++ /dev/null`.

Check the proposed removals against the stock files you expect to retire. Confirm that the plan keeps customized legacy files and application-owned changes, including changes to files that receive packaged policy blocks. Check the plan's lists of retained legacy files and references when present. Investigate unexpected removals or stock files left behind before applying.

Migration compares each removable file's path, tracked blob, mode, and worktree bytes with the selected template. It keeps existing Codex settings and customized policy text and appends the packaged policy blocks. Literal references in retained files keep the legacy tooling and dependencies on which those files rely. The scan skips Markdown and installed npm dependencies. Check dynamically constructed paths against the proposed removals. If the stock workflow runs application tests or customized npm scripts, move those application checks to a dedicated workflow before retiring the stock check.

Review the plan, then rerun without `--plan`, or pass `--yes` after `migrate` for scripted application. Migration adds the pinned validation workflow and installation record, and retains the existing workflow configuration, CODEOWNERS, Project binding, publishing identities, and private host credentials. Open one PR for human merge. Confirm GRAIT and application CI before resuming operations with the pinned CLI. Check the staged [setup review command](operations.md#review-publication) if an existing rule requires agent review for the configuration PR before activation.

If a file transaction is interrupted, preserve the journal and retry with both original pins.

### Repair a legacy template checkout before migration

The source-checkout setup commands apply to a template repository that still includes GRAIT's legacy tooling. Use this path if migration requires repairing an unconfigured template or incomplete publishing bindings first. Stop its automation, review the existing Project and App bindings, and use the clean target branch for the repair.

```sh
npm run setup -- --plan --repo OWNER/REPOSITORY
npm run setup -- --repo OWNER/REPOSITORY
```

The legacy setup can publish its own configuration commit through the writer App. After an interrupted legacy publish, check the remote branch and PR first, then rerun `npm run setup -- --publish` on the exact clean configuration branch if publication needs to be retried. After human merge and successful default-branch CI, `npm run setup -- --activate` activates that legacy checkout. Return to [packaged migration](#migrate-a-configured-template-to-the-pinned-cli) once its configuration is sound.

## Ruleset configuration fallback

Setup and activation manage **Required delivery gates** and **Release tag protections**. The delivery gates require agent review, CI, CODEOWNERS approval, conversation resolution, and squash merges. The reviewer App posts the agent review. Human code owners approve and maintainers merge.

**Release tag protections** actively restricts creation, updates, and deletion of `v*` tags during setup and after activation. All three restrictions share one bypass for the configured release App or, if no release App is configured, the designated human operators.

On an existing installation, setup or activation applies and verifies the consolidated release ruleset before removing the legacy **Release tag creation** and **Immutable release tags** rulesets with the original GRAIT policies. If you configure a migration manually, make **Release tag protections** active and confirm its target, rules, and bypass actors before removing the two legacy rulesets.

Packaged setup stages **Required delivery gates** with the installed configuration check for fresh repositories. When this ruleset already enforces checks, packaged setup leaves it active for the configuration PR. Activation uses the job name from the installed workflow verified on the default branch. For older check names, follow the [required-check transition](#switch-to-the-grait-configuration-validation-check).

For existing installations with the legacy **Human merge authority** ruleset, open the repository ruleset settings at `https://github.com/OWNER/REPOSITORY/settings/rules` and set its enforcement to **Disabled**. Maintainers can then squash-merge after the required delivery gates pass. Setup and activation leave the legacy ruleset as configured.

If GitHub rejects a ruleset operation or the rulesets are unavailable, setup prints the repository settings URL and complete JSON configurations for the delivery and release-tag rules. It explains the failure and waits for your choice:

- Configure the rules manually where supported, then enter `completed` to have setup verify them and continue.
- Enter `continue` to acknowledge that GitHub rules are unenforced and continue setup. Agent instructions still require human PR approval and merge; agents never merge or release.
- Enter `pause` to stop and return later. Keep the existing Apps, Project, and setup state.

On GitHub Free private repositories, manual configuration cannot enable the unavailable feature. You can explicitly continue without enforcement, or enable rulesets through a supported GitHub plan or a deliberate visibility change. Setup never changes your subscription or repository visibility.

For a noninteractive run, read the printed configuration and explicitly acknowledge unenforced rules with:

```sh
grait init --yes --acknowledge-unenforced-rules
```

Repeat your original revision, target, harness, and Project flags as needed. `--yes` accepts the ordinary setup plan only; it does not acknowledge unenforced rules. Keep the saved Apps, Project binding, and Git revision when retrying. A ruleset pause can leave provisioning state before the installation artifacts are applied. If the command leaves a stale lock, follow the [recovery instructions](#resume-remote-hosts-and-credentials).

Activation needs its own acknowledgement if GitHub still cannot enforce the rules:

```sh
grait activate --acknowledge-unenforced-rules
```

Each invocation attempts automatic ruleset configuration again. The repository variable `RULESET_ENFORCEMENT` records `pending`, `staged`, `active`, or `unenforced`; acknowledgement never claims that rules are active. Other setup failures, including invalid credentials, Project permissions, CI, or configuration, still require correction.

## Update notice

When both standard output and standard error are interactive terminals, `grait` checks the public npm registry for a newer stable `@rodush/grait` release and prints an update notice on standard error after the command finishes. The notice names the latest and running versions. Outside a pinned repository it suggests `npm install --global --ignore-scripts @rodush/grait@VERSION`. In a repository with `.grait/installation.json`, it suggests installing that version and then running `grait upgrade` on an integration branch; see [upgrade an existing installation](#upgrade-an-existing-grait-installation).

The check is an anonymous read of the public package document. It ignores prerelease tags, gives up after about one second, and never changes the command's standard output or exit code. Registry and cache failures are silent. GRAIT records each check, including failed ones, in `$XDG_CACHE_HOME/grait/update-notice.json` (or `~/.cache/grait/update-notice.json`), so it contacts the registry at most once every 24 hours per user.

The update notifier is disabled when `CI` is set or output is not a terminal. To turn it off, set `GRAIT_NO_UPDATE_NOTIFIER=1`.

## Upgrade an existing GRAIT installation

Install the desired GRAIT version from the [public npm registry](#install-from-the-public-npm-registry) or [GitHub Packages](#install-from-github-packages), or run [the pinned CLI](#choose-and-run-a-pinned-cli) at the reviewed version or historical Git revision. In the target repository, create an integration branch and run the interactive upgrade. The [changelog](changelog.md) lists what changes in each version and any action to take before or after upgrading.

```sh
grait upgrade
```

When there are changes to apply, `grait upgrade` displays the plan and asks `Apply this upgrade plan? [y/N]` before writing any changes. Enter `y` to apply the plan. Press Enter to cancel. A separate `grait upgrade --plan` run is optional. Use it to display the plan and exit without applying it.

The plan reads the current version and revision from `.grait/installation.json`. The running package's version and verified Git revision are the target. The plan also shows the validation workflow pin and the paths to add, change, or remove. Add `--show-diff` to see the full patch.

For scripts, `grait upgrade --yes` displays and applies the plan without prompting. The transaction updates managed instructions, the validation workflow pin, and the installation record. It preserves the project-owned workflow configuration, CODEOWNERS, and text outside GRAIT-managed blocks. If a managed edit conflicts, restore the recorded managed content and move the customization outside its block before retrying.

To select a different revision or recover from unverifiable package provenance, pass `--revision` with a full Git SHA or its 12-character prefix. GRAIT fetches and verifies the selected package when needed. New SHA pins resolve to exact published releases. Historical SHAs with a bundled CLI still resolve through Git. Add `--plan` if you only want a preview. Use the same pin if you preview and then apply.

```sh
grait upgrade --revision FULL_TARGET_SHA
```

If an upgrade was interrupted, retry with the package verified at the recorded target revision or pass that revision with `--revision`.

Commit the complete upgrade in one PR. After human merge and CI, update `GRAIT_VERSION` and `GRAIT_REVISION` to the values in `.grait/installation.json` before running day-to-day commands. For a template installation, [migrate first](#existing-template-based-repository).

### Move an existing Git-pinned workflow to the registry

The current required check can keep running against its historical commit while you prepare the upgrade. The generated check runs `npm exec` from the adopter checkout, so the project `.npmrc` applies, including any `min-release-age` setting. Before changing the workflow, run this from the adopter repository root to confirm npm accepts the exact release under that policy:

```sh
npm exec --yes --ignore-scripts --registry=https://registry.npmjs.org --@rodush:registry=https://registry.npmjs.org --package='@rodush/grait@VERSION' -- grait --version
```

If npm reports `ETARGET`, the release is still too new for the policy. Keep the historical Git pin in use until the exact release is eligible, then retry. Do not lower, bypass, or remove the `min-release-age` policy to adopt a release sooner.

Once the check prints the version, install or run that exact CI-built public release, then run `grait upgrade --plan --show-diff` and confirm the generated workflow selects that version and verifies the full source SHA. Apply with `grait upgrade` and commit the workflow and installation record together. Keep the existing required check named **GRAIT configuration validation**. After the upgrade PR passes CI and a maintainer merges it, use the new exact package version for local operations.

## Inspect or switch the installed harness

`grait harness info` prints a read-only summary of the active harness only: whether its CLI is available and signed in, the resolved model and reasoning profile of each role, and its GRAIT-managed paths. It exits successfully even when the CLI is missing or signed out, and reports that state.

`grait harness switch codex|claude|copilot` makes another native harness the active one without reinstalling GRAIT. Run it on an integration branch with the same GRAIT version and Git revision that `.grait/installation.json` records. Otherwise it refuses and points to `grait upgrade`. It takes no `--revision` and changes nothing else about the installation.

```sh
grait harness switch claude --plan --show-diff
grait harness switch claude
```

`--plan` shows the current and target harness and the paths that would be added or changed, without writing. `--show-diff` adds the artifact patch, and `--yes` applies without a prompt, as for `grait upgrade`. One recoverable transaction updates `engine` in `workflow.config.json`, `harness` in `.grait/installation.json`, and the recorded ownership. Nothing is removed: the files of other harnesses are kept, and so are your `roleProfiles` and `tdd.profiles`, so switching back restores your earlier settings. Target-harness files that do not exist are generated as `grait init --harness` would. For files that exist, GRAIT regenerates the managed blocks of the shared files `CLAUDE.md`, `.github/copilot-instructions.md`, and `.codex/config.toml` and keeps the text you wrote outside the blocks. Skill and role files (`grait-*`) are replaced entirely, regenerated in full, so edits to them are lost. Edits inside managed blocks are not preserved. `AGENTS.md` is not changed; harness-specific instructions live only in that harness's own files. Unusable carry-over model or reasoning values for the target harness are reported before any write. Fix `workflow.config.json` and retry. Repository and Project bindings, publishing Apps, maintainers, and unrelated configuration are unchanged. Selecting the active harness changes nothing, and retrying an interrupted switch finishes it.

The switch needs no network access and ignores workflow state: a story In Progress or Review does not block it, so you can start in one harness, reach Review, switch, and finish. It refuses, and names the issue, only while a live worker, reviewer, or orchestrator session holds a reservation. `--plan` stays available and reports that blocker. The target harness's CLI must be installed and signed in. A checkout without an installation record, such as a template checkout, must [migrate first](#existing-template-based-repository).

After applying:

1. Review and commit the changes together, and open a PR for a human to merge.
2. After the merge and a passing default-branch validation, rerun `grait activate`. The installed artifacts changed, so the earlier activation no longer matches.
3. Start a new session in the new harness.

## Switch to the GRAIT configuration validation check

Init, migration, and upgrade generate one adopter workflow, `.github/workflows/grait.yml`. GitHub Actions lists it as **GRAIT validation**. Its job, **GRAIT configuration validation**, runs `grait validate` to check the installed configuration and managed files. In the PR's **Checks** tab, look for that job under **GRAIT validation**. A retained legacy **Template CI** workflow may still report **Template validation** separately.

Older GRAIT installations and template repositories may require **Template validation**. Coordinate the switch with an administrator when a migration removes the stock legacy workflow or an upgrade renames the installed job.

Activation reconciles **Required delivery gates** to GRAIT's managed configuration, which requires the GRAIT validation check and **Agent review**. Keep application checks in separate administrator-managed rules.

1. Check **Settings → Branches** and **Settings → Rules → Rulesets**, including the **Required delivery gates** ruleset and any inherited rules. Identify which **Template validation** requirements refer to the outgoing GRAIT workflow. If the managed ruleset also contains application checks you still need, require those checks in a separate active rule with equivalent branch coverage, publisher binding, and enforcement. Verify they are required there before removing any requirement from the managed ruleset or running activation. If retiring a legacy workflow that supplies application checks, replace those checks with dedicated application jobs and verify their requirements before removing the legacy ones.
2. Open the integration PR containing the generated workflow and inspect its GitHub checks. Wait for **GRAIT configuration validation** from GitHub Actions to succeed on the current PR revision. For adopters using `ci.requiredChecks` in `workflow.config.json`, update the outgoing GRAIT entry in the PR to the exact new check name and its GitHub Actions publisher App ID. Keep entries that still refer to required application checks, including a retained **Template validation** check. Use the reviewed integration checkout for the [staged setup review](operations.md#review-publication) when the configuration PR requires agent review before activation.
3. Before merging the integration PR, replace the outgoing GRAIT context with **GRAIT configuration validation** in each applicable branch protection rule and ruleset. Select GitHub Actions as the publisher and preserve the other delivery gates. Check the PR merge box for missing requirements, then have a human merge after the configured checks and reviews pass.
4. Confirm the new job succeeds on the updated default branch. Run `grait activate` there when setting up the packaged workflow or reconciling its managed ruleset. Update any remaining open branches to include the new workflow before merging them.

For check name, publisher, and recent-run requirements, see [GitHub's required status check troubleshooting](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).

## Resume, remote hosts, and credentials

- **Interrupted setup.** Keep the private recovery state and retry `grait init` from the same checkout. GRAIT reuses the saved revision and setup choices. Repeat any explicit overrides you still want to apply. An interrupted file transaction is reported by preview and recovered by a confirmed retry. If App registration or Project creation has an uncertain outcome, reconcile the recorded object before retrying. If activation failed, reconcile the cause and rerun `grait activate` at the same pin.
- **Interrupted configuration publication.** The packaged installer applies artifacts locally. Keep the configuration commit and check the remote branch and PR before retrying a push or PR creation with your authorized GitHub account. If the PR already exists, continue with it. For a claimed story, use [writer publication recovery](operations.md#pause-and-recovery).
- **Stale setup lock.** Activation recovers an identifiable stale setup lock on retry. If init is blocked or activation cannot recover the lock, inspect it and verify its process has stopped before removing only that stale lock. Keep the journal and App credentials for recovery.
- **Another host.** Authenticate GitHub CLI and the native harness there, stop the old orchestrator, and securely transfer the private `<git-common-dir>/grait-setup/` directory with mode 700 for the directory and mode 600 for files. Exclude the old lock. Run `grait activate` on the new host after transferring setup state. For key import during initial provisioning, see the [publishing identity bindings](setup.md#publishing-identity-bindings).

On an SSH host, pass `--no-browser` to `grait init` and forward the printed callback port to your browser machine, for example `ssh -L PORT:127.0.0.1:PORT HOST`. Open the printed loopback URL and finish GitHub's approvals. Setup uses the saved port on retry.

Run **one orchestrator host per Project**. Command locks coordinate linked worktrees that share Git metadata. Keep private setup data out of commits and PRs. See [architecture](architecture.md), [setup reference](setup.md), and [Project access troubleshooting](project/setup-troubleshooting.md).
