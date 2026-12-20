# Operations

Complete [installation and activation](installation.md) first. Define the [pinned CLI function](installation.md#choose-and-run-a-pinned-cli) with the version and revision recorded in `.grait/installation.json`. Run the commands from the target checkout or the assigned issue worktree as directed below. Use one host per Project. The parent runs in the official harness, and deterministic commands coordinate GitHub state.

## Start and inspect

```sh
grait orchestrator start
grait orchestrator status
```

The default is five concurrent workers; [configure worker concurrency](setup.md#configure-worker-concurrency) with `maxConcurrentWorkers` in `workflow.config.json`. Native harness sessions are not an unlimited background service: subscription limits, permission prompts, or human/CI waits may stop progress. Save committed handoffs and continue from the recorded state rather than starting duplicate work. There is no automatic API-billing fallback.

## Triage and claim

Create the issue with its problem, acceptance criteria, validation, and native blocked-by relationships. The triage role returns a JSON assessment:

```json
{
  "version": 1,
  "issue": 123,
  "digest": "SHA256_OF_CURRENT_TITLE_AND_BODY",
  "ready": true,
  "blockers": [],
  "questions": [],
  "checklist": {
    "scope": true,
    "acceptance": true,
    "validation": true,
    "dependencies": true,
    "alignment": true
  },
  "tdd": { "required": true }
}
```

Compute the digest from the current GitHub issue title and body. Replace `OWNER/REPOSITORY` and `123` with the repository and issue number:

The parent runs triage in the background alongside implementation and review when Ready is below `maxReady`. It selects Backlog candidates by Project priority, then queue order, and continues dispatching eligible Ready stories while triage runs. Triage uses the same `maxConcurrentWorkers` pool as the other specialists.

When each assessment returns, the parent records it with the ready command below and requests that the harness stop or close the triage sub-agent as needed. The parent keeps counting the triage worker while it is active or stopping, even when a claim frees a Ready slot. It releases the worker slot only after the harness confirms that the agent has stopped or completed. A confirmed completed thread can stay visible after the slot is free.

Blocked candidates stay in Backlog. The triage pass ends when Ready is full, no further candidate can become Ready, or a pause or capacity limit prevents further work. The parent rechecks when a claim frees a Ready slot, a completed dependency changes eligibility, or a worker becomes available.

```sh
gh api repos/OWNER/REPOSITORY/issues/123 | node --input-type=module -e '
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const { title, body } = JSON.parse(readFileSync(0, "utf8"));
const hash = createHash("sha256").update(JSON.stringify([title, body || ""]));
console.log(hash.digest("hex"));
'
```

Blocker references use `owner/repository#N` and must exactly match native GitHub blockers. Use `ready: false` while any blocker remains incomplete. Ready holds up to `maxReady` stories across the Project (five by default). Claiming a Ready story frees a Ready slot for another eligible Backlog story. An exemption uses `"tdd": {"required": false, "reason": "Concrete reason testing is inapplicable"}`. An outsider needs maintainer admission via `agent:admitted` unless current write access or configured identity makes them trusted.

```sh
grait orchestrator ready --issue 123 --file /tmp/triage.json
grait orchestrator claim --issue 123
grait orchestrator worktree --issue 123
```

The orchestrator counts In Progress stories and Review reservations before each new claim. It can claim eligible Ready work when fewer than five story slots are occupied and can dispatch it when a worker is available. A current-head approval with no effective request for changes frees the story slot, even while inline threads are still open. Pending, rejected, and unverifiable Review stories each occupy one slot. See the [workflow rules](workflow.md#claiming-and-delivery) for how reviews count. Existing claims and Review fixes remain resumable.

The command reserves In Progress before work. Repeated accepted claims return the same issue branch. The command checks current scope, dependencies, and the combined five-story cap. Blockers closed as completed block nothing, so adding or removing one after triage is not a dependency change; a new or reopened incomplete blocker still stops the story. Inaccessible active items count against capacity. Budget one `maxConcurrentWorkers` slot for each active reviewer, with one active reviewer per story. The worktree command prints the assigned absolute path and head. Give that path, acceptance digest, committed SHA, scope, and next owner to each specialist.

## Tester-first implementation and publishing

Follow [TDD](tdd.md) for the committed Red/Green handoffs. The parent may delegate natively using the assigned worktree, or start a native specialist session there:

```sh
grait orchestrator worker --issue 123 --role test
```

Run verification/publishing from the assigned issue worktree. Only one role may own it at a time. After accepted implementation and Green:

```sh
grait github push --issue 123
grait github pr --issue 123 --title 'feat: implement accepted behavior' --body-file /tmp/pr-body.md
```

Complete the accepted scope, validation, and relevant documentation before publishing. The publisher opens a normal ready-for-review PR with `Closes #123` and requires accepted independent Green for that exact head (or a reasoned triage exemption). Include actual validation evidence and risks in its body.

For PRs to `rodush/grait`, include a **Package release** section in the PR body supplied to `--body-file`. For changes to the shipped CLI, its public behavior, or its installed artifacts, choose **Release with this PR**. The primary contributor selects the version, explains the SemVer bump, and includes the updated manifests in the PR. For source-only changes that leave the shipped package and its installed artifacts unchanged, choose **No release needed** and give the reason. Follow the [package release procedure](grait-development.md#decide-and-prepare-a-package-release).

Synchronize the Project:

```sh
grait orchestrator sync --pr 456
```

Use `--draft` on the PR publishing command only when the user explicitly requests work in progress or early feedback. Drafts are not the normal delivery state and do not imply completed work. After finishing such a draft and obtaining exact-head Green or the accepted exemption, use `grait orchestrator ready-pr --pr 456` to mark it ready and synchronize the Project. Marking the PR ready allows GitHub Actions to validate it. Review waits for the configured CI checks on its current head, and humans still approve and merge. Publishing is limited to the claimed issue branch and configured writable paths; no force-push, merge, or release command is supplied to agents.

For workflow file changes in `rodush/grait`, the push command checks independent Green for the exact head and uses the configured workflow-capable `GH_TOKEN` for that issue branch. The Writer App handles PR creation and ordinary pushes. See [GRAIT's source repository write scope](grait-development.md#source-repository-write-scope).

## Review publication

Assign the exact PR head and trusted policy to the separate local reviewer. GitHub is the shared review record: the reviewer must publish a readable formal decision and inline findings on the remote PR, not merely return a local report. The parent passes a structured payload to the identity-scoped publisher, for example:

```json
{
  "version": 1,
  "pr": 456,
  "head": "EXACT_40_CHARACTER_PR_HEAD_SHA",
  "round": 1,
  "verdict": "REQUEST_CHANGES",
  "blockers": ["src/parser.mjs:parse:empty-input"],
  "rethink": false,
  "conflicts": false,
  "body": "Explain the concrete defect and evidence.",
  "comments": [
    {
      "path": "src/parser.mjs",
      "line": 12,
      "side": "RIGHT",
      "body": "P1 [src/parser.mjs:parse:empty-input]: explain this finding."
    }
  ]
}
```

Use APPROVE with no blockers/rethink/conflicts for a complete clean review; COMMENT for incomplete evidence or human judgment. Inline comments must reference actual diff lines; `LEFT` is for deletions, `RIGHT` for additions/current code. The review skill defines severity and stable IDs.

```sh
grait orchestrator review --pr 456 --file /dev/stdin
```

Supply the JSON payload above on standard input and close the input stream. Hosts without `/dev/stdin` can use `--file PATH` with a temporary transport file. The JSON carries exact-head/round metadata for validation; testers and fixers read the published GitHub conversation directly and do not need that file.

Run `grait github checks --pr N` to see the current head SHA, readiness, and check names, publisher IDs, statuses, conclusions, and run links. The `required` list shows each configured check, including any with a `missing` status. In `workflow.config.json`, list each required GitHub Check Run under `ci.requiredChecks` as an object with its exact `name` and the positive numeric publisher `appId` returned by GitHub's Check Runs API. Configure jobs to run full project validation and report on the PR head. Existing configurations without this list keep their existing GitHub merge protections. Configured checks must complete with the `success` conclusion. Missing, pending, skipped, failed, and older-head runs keep review waiting, and the latest run ID for each configured name and publisher takes precedence. Open the affected run link and read its annotations or the failing step excerpt when investigating.

For a setup/migration PR that must satisfy existing active agent-review rules before the new host is activated, a configured human operator can explicitly publish its locally evaluated review with `grait orchestrator review --setup-review --pr N --file PATH`. This permits only the reviewer publishing operation during staged setup; it never enables claims, implementation, or a fix loop. Existing issue/PR pause state and lifetime limits still apply. Use ordinary review publication after activation.

The publisher uses the reviewer App, verifies the actual GitHub review identity/head/decision, and records lifetime history. Only a valid approval makes the writer's `Agent review` status succeed for that exact SHA. A new head needs a new review. Humans still approve and squash merge.

### Resume review after a push

`grait orchestrator status` adds `reviewRecovery` to a claimed Review row when its open, ready PR advances beyond recorded Green or a recorded review. This includes claims with an accepted TDD exemption. Read the PR conversation and run recovery from the coordinator checkout when a reviewer slot is available.

```sh
grait orchestrator resume-review --pr 456
```

Recovery uses the repository's trusted default-branch policy. It compares the PR-specific delta with the trusted base and checks the current issue scope against the accepted triage.

For TDD claims, the previous Green head must be on the candidate's first-parent history. Recovery checks each later commit on that history. Each merge must have exactly two parents, with the second parent reachable from the verified default branch and a unique merge base. Recovery accepts changes inherited through a trusted merge when the test and fixture paths match Git's replay or resolve a conflict that Git reported on them while keeping both sides' changes. A merge from the default branch, with its conflict resolution, needs only Green on the merged head, CI, and re-review; no new Red.

Replay needs Git 2.41 or newer and uses the first parent's attributes with Git's built-in drivers. When the parents differ in tracked `.gitattributes` files, the test paths must also merge cleanly and match the committed result under the trusted upstream parent's attributes. A direct test edit, a new PR-specific test path, a test edit outside a reported conflict, a test conflict resolved by taking one side, or a test conflict that only the trusted upstream attributes reveal requires reconciliation with a fresh tester handoff. If Git cannot prove the merge or its ancestry, reconcile the reported commit with the maintainer before resuming.

The candidate for a TDD claim must stay within the previous PR's implementation paths and current write scope. In-scope Markdown, reStructuredText, AsciiDoc, and Org documentation paths may be added. Resolutions on other paths still go through scope checks, verification, and review.

For a TDD claim, the command reruns the accepted Red and candidate snapshots and records fresh Green only for the verified revision. The candidate run also includes the tests the merge brought in. Edits to existing PR tests and fixtures after the recorded Green, including inside a merge, are accepted when every accepted test passes; a new test path or test ID still needs a fresh tester handoff. When a test fails, recovery refuses, names the test ID, and prints a runnable `grait orchestrator next --issue N --pr N --ci`, which starts a correction cycle on that head without Green recorded there; a correction that adds no test ID closes with Green alone. For a TDD exemption, recovery checks the exact PR-specific paths against the implementation write boundaries before the CI gate. Required checks are rechecked after reserving a reviewer. `wait-ci` leaves the claim in Review and releases any unused reservation. Rerun after CI changes. If a required check fails on fresh Green, the existing `next --ci` correction path applies.

GitHub's **Update branch** button, or any other push to a reviewed PR, advances the head past its completed Green. The next `review` or `next` refuses with the recorded Green and points to `grait orchestrator resume-review --pr N`; `next` checks the remote PR head, so the issue worktree can still be at Green. There is no `resume-review` hint while a tester or implementer handoff is unfinished, when the head equals the recorded head, or when the recorded Green is not an ancestor of the current head. When the PR head still equals the recorded Green and only the issue worktree has newer commits, `next` reports them as unpublished.

Run the coordinator from current code on an up-to-date default branch. State-changing commands (`orchestrator ready`, `rescope`, `claim`, `worktree`, `worker`, `verify`, `handoff`, `next`, `resume-review`, `review`, `reply`, `ready-pr`, `sync`, and `github push`, `pr`, and `reply`) refuse an outdated or unidentifiable CLI before reading workflow settings or calling GitHub. The read-only `orchestrator status` and `github checks` warn and continue. Versions are compared numerically, and the requirement depends on the checkout:

- With a `.grait/installation.json` pin, the running version must be at least the pinned version and, at that version, the running revision must equal the pinned revision. The refusal prints the `npm exec ... -- grait install-global` command for the pinned release or historical Git commit.
- Source scripts from a checkout with a `rodush/grait` `origin` (unless the target's `workflow.config.json` names another `controllerRepository`) compare with the remote `main` `package.json` and tip. At the same version, a `HEAD` that equals or contains the tip is current, including a story branch ahead of `main`. In a shallow checkout, such as CI's, when the ancestry cannot be proven locally, the gate deepens the checkout with a credential-free `git fetch --unshallow` from the source repository URL and checks again. Only this same-version check deepens history; a newer or older version is decided without it. If the deepening fetch fails, state-changing commands refuse, and read-only commands warn that freshness could not be verified and continue.
- A packaged or global `grait` without a pin is checked against the remote `main` when the target checkout's `workflow.config.json` names `rodush/grait` and its `origin` is that repository. The gate reads the package version and the minimum compatible CLI version, `graitMinCliVersion`, from `package.json` at the `main` tip:
  - Below the minimum, the CLI is stale.
  - From the minimum through `main`'s version, the CLI is current when `main` contains its source revision, so a published release keeps working after later releases and merges until the minimum is raised. A build from a branch or fork, or one without a source revision, is stale. Shallow checkouts are deepened the same way as for source scripts.
  - Above `main`'s version, the CLI is current.
  - A minimum that is missing, is not a plain `X.Y.Z` string, or is higher than `main`'s package version fails closed for every running version, including a CLI newer than `main`: state-changing commands refuse and read-only commands warn. Updating the CLI does not help; fix the field on `main`. Source scripts do not read the field and can publish the fix.

  The target checkout's `HEAD` does not take part. A refusal or warning about a stale CLI prints `npm install --global --ignore-scripts @rodush/grait@<minimum>` and the commands that build and install `main` without a registry, for the [publication window](grait-development.md#when-to-raise-the-minimum-compatible-cli-version). [Required CI](grait-development.md#decide-and-prepare-a-package-release) keeps the same version equivalent to the same shipped behavior and rejects a candidate with an invalid minimum. Other unpinned repositories are not gated.

Run workflow commands, including those for a claimed story branch, with a current installed `grait`; see [CLI entry points](grait-development.md#cli-entry-points). Keep the story `HEAD` as it is: merging or rebasing onto `main` changes the handoff diff and moves `HEAD` off recorded Green.

The running revision is the package manifest's `graitSourceRevision` for a packaged CLI, or the checkout's `HEAD` for source runs; an unknown running revision at the required version is current, except for a packaged CLI without a pin in `rodush/grait`. The public `main` lookup disables credential helpers.

`resume-review` and `review` without a recovery assignment also fetch the repository's default branch, using the writer token only for that fetch, and refuse a local default branch that is missing, behind, or diverged. The refusal comes before recording or publishing anything and prints the SHAs and the update command.

When `resume-review` returns `review`, delegate one reviewer in a separate worktree at the returned `head`. Include the returned `round` and `assignment` in the review JSON. Repeated calls return `already-assigned` while that reservation is open. After a restart, continue tracking the original specialist. If the harness confirms it stopped or never started, release the recorded assignment and then rerun recovery. An uncertain formal GitHub review requires reconciliation before releasing the assignment. If publication stopped after the formal review was recorded, rerun recovery to finish its `Agent review` status without assigning another reviewer. A default-branch fast-forward can preserve the reviewed comparison. Status recovery verifies that the current head and unique merge base match that comparison before publishing.

```sh
grait orchestrator resume-review --pr 456 --release-assignment ASSIGNMENT_ID
```

If the head advances during review, the old report cannot approve the new head. Stop the old specialist, reconcile its reservation, and use the new head. Existing review rounds and the lifetime limit carry forward.

### Follow-up conversation

Use the [decision handoff protocol](worktrees.md#record-decisions-before-handoff) to carry material decisions from parent chat and role conversations into the linked GitHub issue or PR. Include links to that record in the next assignment.

Read reviews and inline comments from GitHub, for example:

```sh
gh pr view 456 --repo OWNER/REPOSITORY --json reviews,comments
gh api --paginate repos/OWNER/REPOSITORY/pulls/456/comments
```

Keep corrections and verification in the original threads, with stable finding IDs, fix commits, and test evidence. Agents only reply; the human operator resolves all review threads, and no GRAIT command resolves or unresolves one. Never treat a push or an outdated diff as verification, or delete earlier findings.

Post fix replies and answers to maintainer comments as the writer App, and verification replies as the reviewer App:

```sh
grait github reply --pr 456 --comment 789 --body-file /tmp/reply.md
grait orchestrator reply --pr 456 --comment 789 --body-file /tmp/reply.md
```

`--comment` is the numeric REST ID of any comment in the inline thread; the reply is posted to the thread's root comment. Both commands require an open, admitted PR from the claimed branch that closes exactly one claimed issue, with current triage, an In Progress or Review status, and no pause or needs-human state. They need no Green evidence or issue-branch checkout, and a reviewer reply records no review round or formal decision. The output reports the reply ID, its URL, and the recorded author. If GitHub records an author other than the expected App, the command fails after the reply was posted; inspect the thread before retrying. Comments in the general PR conversation are not thread replies.

Submit a **Request changes** review on GitHub against the current PR head to authorize an incremental fix, including after an agent approval. The review must still be effective when the orchestrator reads it. A comment alone provides no fix authorization. The issue stays in Review.

From the claimed issue worktree at the previous verified Green commit, run:

```sh
grait orchestrator next --issue 123 --pr 456
```

The command also handles an agent `fix` decision. An agent `rethink` decision first needs an In Progress slot. Pause states and review limits still apply.

If a required CI check fails before formal review, find the failing step or annotation through `grait github checks --pr N`. From the claimed issue worktree, start a tester-first correction on the current Green head:

```sh
grait orchestrator next --issue 123 --pr 456 --ci
```

The issue stays in Review. This command requires a completed `failure` from a configured check on the exact PR head and an open, ready PR. The corrected head needs independent Green and successful required CI before formal review.

Stop if the command reports `pause`; do not reset its history. After a human merges:

```sh
grait orchestrator sync --pr 456
```

Only a merged, issue-linked PR completes the story. A closed unmerged PR needs triage/human judgment. Clean up task-owned worktrees only after confirmed human merge and released ownership.

## Pause and recovery

Add `agent:paused` to an issue/PR, or set repository variable `AUTOMATION_ENABLED=false` to stop local commands. A running native agent must be stopped in its harness as well; labels cannot terminate an OS process instantly. Revoke App keys/installations for an immediate credential incident.

The ledger preserves review rounds, exact heads, claims, pending intentions, and stop reasons. Duplicate/malformed state and uncertain external writes fail closed. A human reconciles the actual branch, PR, review, and Project before resuming; never delete/reset a ledger to make a command pass. Legacy pending hosted operations must be stopped and their evidence reconciled during migration. The ten-round lifetime cap survives restarts and ordinary author pushes.

For a test correction use the explicit [handoff](tdd.md#test-corrections). For interrupted setup, a failed configuration push, or host migration follow [installation recovery](installation.md#resume-remote-hosts-and-credentials). A lock in `<git-common-dir>/grait-setup/lock` is exclusive. Inspect it and confirm its recorded process has stopped before removing a stale lock.

### Recover an In Progress claim after a scope change

If a claimed issue's title, body, or incomplete native blocking dependencies change while it is In Progress (completed blockers do not count), stop the previous worker in its harness and confirm it has relinquished the worktree. Preserve its changes as commits and leave the worktree clean. A remaining worker reservation or unresolved operation needs reconciliation before recovery.

Prepare fresh [triage JSON](#triage-and-claim) with the current issue digest, the current native blocker references, and `ready: true`. Complete the updated checklist, resolve open questions, and wait for every blocking dependency to complete. If the claim has a PR, it must still be an open draft on the issue branch with `Closes #123` for this example. Resolve issue and PR pauses before continuing.

```sh
grait orchestrator rescope --issue 123 --file /tmp/updated-triage.json
grait orchestrator worktree --issue 123
```

Recovery keeps the In Progress reservation, branch, and existing commits. It discards the old TDD handoff and its Red and Green evidence. The worktree command gives the tester ownership at the current committed head and carries forward the previous passing baseline for verification. For an unfinished cycle this is its original baseline, even if the branch already contains failing tests. After a completed cycle the latest verified Green head becomes the baseline. The tester covers the revised scope and the orchestrator verifies fresh Red and Green. Follow the reasoned triage exemption if the updated assessment declares one. Push the accepted revision and use `grait orchestrator ready-pr --pr 456` to promote an existing draft after validation. Open a ready-for-review PR through the usual publisher if the issue has no PR.

If a history rewrite leaves the recorded handoff head outside the branch, `verify --phase red` accepts it without ledger edits only while the central repository has no branch of that name; it then drops the recorded Red and runs a fresh Red from the recorded baseline. A published branch must keep the old head as an ancestor ([TDD](tdd.md#test-corrections)).

Repeating recovery with unchanged scope leaves the current handoff intact. Once the issue enters Review or the PR is ready, use the [review and fix workflow](workflow.md#review-and-fixes) or obtain operator reconciliation before continuing.

### Reconcile an interrupted publication

If a claimed story's writer publication was interrupted, preserve the clean committed worktree and compare its head with the remote issue branch. Check for a PR before retrying creation:

```sh
git ls-remote origin refs/heads/agent/issue-123
gh pr list --repo OWNER/REPOSITORY --head agent/issue-123 --state all
```

If the branch is absent, retry `grait github push --issue 123` from the assigned worktree. If the remote branch matches the accepted head and no PR exists, rerun the original `grait github pr` command. If a matching PR already exists, continue with `grait orchestrator sync --pr 456` using its PR number. Have an operator reconcile a different remote head or an unexpected PR state before retrying.

## Dependency updates

In the GRAIT source repository, Dependabot updates the deterministic Actions and npm lockfile. Keep action references SHA-pinned with a readable release comment and choose stable releases at least three days old. Treat dependency PRs like any other admitted contribution and apply the same CI, review, and human merge gates. Adopted applications update the GRAIT pin through the [upgrade workflow](installation.md#upgrade-an-existing-grait-installation).

## Optional releases

The GRAIT source repository includes a deterministic, manual `release.yml` for maintainers. Packaged installation supplies GRAIT validation, and application owners manage their own release workflow. To configure the source repository's optional release workflow, give a dedicated release App contents write access, set `RELEASE_APP_CLIENT_ID` and `RELEASE_APP_ID`, and store its key only as `RELEASE_APP_PRIVATE_KEY` in the protected `release` environment. With a numeric `RELEASE_APP_ID`, the release App is the sole bypass actor in the active **Release tag protections** ruleset. Human-only token mode uses the designated human operators when no release App ID is configured. The bypass allows these actors to create, move, and delete matching `v*` tags. Other writers are subject to all three restrictions.

A configured human operator requests a version from the default branch:

```sh
gh workflow run release.yml -f version=v1.2.3
```

The environment requires human approval. The script requires successful CI on the current default head. It rejects an existing version tag, creates a fresh tag, verifies it points to the validated source commit, and publishes the release. Agents never dispatch this workflow. It uses no model, provider key, or subscription allowance. Application deployment is project-specific.
