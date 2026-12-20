# Tester-first local development

## Ownership and evidence

A testable issue follows **tester → independent Red verification → implementer → independent Green verification → reviewer**. Every AI role runs in the user's harness. A deterministic local verifier runs focused acceptance tests from committed snapshots. GitHub Actions runs the full suite and required repository checks.

The tester alone creates/edits/deletes/renames configured test files. The implementer alone changes production paths and treats test source, fixtures, and assertion internals as a black box. Both use the SAME issue worktree/branch sequentially at exact committed handoffs. The orchestrator owns an independent checkout and authorizes the next role only after verified evidence. See [worktrees](worktrees.md).

## Configure the application runner

New packaged installations leave application write scopes, test patterns, and the runner unconfigured. Before starting testable work, set `allowedWritePaths`, `tdd.testPatterns`, and `tdd.implementationPaths` in `workflow.config.json` to match your application. Allow both the intended production files and the tests in `allowedWritePaths`. Test globs support nested, separate, or collocated test files and take precedence over implementation scopes. To configure exact paths or directory scopes disjoint from implementation paths, use `tdd.testPaths` in place of `tdd.testPatterns`. Protected paths and both sides of a rename are checked for each role. Set separate model and reasoning preferences in `tdd.profiles`.

Set `tdd.runner.command` to the application's test adapter and its arguments. If the adapter needs dependencies installed first, set the optional `tdd.runner.install` argument array. For example, GRAIT's own tooling installs with `sh -c "npm ci --ignore-scripts --no-audit --no-fund && npm run bundle"` (a single command, so `dist/cli.mjs` exists for tests that run the CLI) and runs `node --test --test-reporter ./scripts/adapters/node-test-reporter.mjs {testFiles}`, using the Node test runner directly with GRAIT's JSON reporter. The optional `{nodeAdapter}` placeholder resolves to GRAIT's Node JSON adapter for applications that prefer it. An application can use any adapter that reports `passed` IDs, `failed` entries with stable `id` and `kind`, and `infrastructureErrors`. Use repository-relative identities without temporary paths or line numbers.

Put `{testFiles}` in the command as a standalone argument. The verifier expands it to one literal repository-relative path per changed test file from the committed baseline to Red, using the configured test ownership patterns. Set optional `tdd.runner.filePatterns` to narrow the selection to runnable files when the ownership patterns also include fixtures. Adapters can also map changed paths to their project's focused runner inputs. Red requires a nonempty selection and checks the selected files that exist at the original baseline. Legacy commands without the placeholder still run as configured. Migrate them by adding `{testFiles}` and teaching the adapter to accept the selected paths as literal arguments.

An accepted TDD exemption, such as a reasoned docs-only exemption, can publish scoped implementation changes with `allowedWritePaths` and `tdd.implementationPaths` configured. Protected paths and any configured test paths still apply.

The verifier archives baseline and candidate commits into disposable directories, strips process credentials, assigns a disposable HOME, installs dependencies with scripts disabled, and runs the configured command. This is process hygiene, not an OS sandbox: arbitrary test code still runs as the user. Use an isolated user/container/host for untrusted execution. Private dependencies may need a deliberate read-only dependency credential mechanism; do not expose publishing/model credentials to tests.

## Red and Green handoff

Prepare the issue worktree using the orchestrator. The initial accepted head is the known baseline. The tester commits acceptance tests. From the assigned worktree, independently run:

```sh
grait orchestrator verify --issue 123 --phase red
```

Red observes; it does not compare. It requires a passing/valid-empty baseline and at least one failing selected test, with every failure an assertion failure and a fixed set of test files. The verifier records the failing IDs it observes as the accepted failing set. Syntax/import errors, missing dependencies, other infrastructure errors, and tests that do not fail are rejected with a message naming the cause. A single failing test is enough. A tester who wants an explicit contract can still pass `--expected FILE`, a JSON array of failing IDs kept outside the worktree such as `["tests/acceptance.test.mjs::accepted behavior"]`; Red then fails when the observed set differs. The verifier checks the tester-only diff, binds evidence to issue/digest/baseline/head, and transfers ownership to the implementer. It publishes hashes and source-free results in the writer-authenticated issue ledger.

The implementer verifies that accepted SHA and changes production only. It runs the focused tests as often as needed and iterates until they pass; no declared list gates that loop. It receives acceptance criteria, public interfaces, stable failing IDs, and explicitly public sanitized observations—never test code or raw fixture/stack output. After committing its implementation, the independent verifier runs:

```sh
grait orchestrator verify --issue 123 --phase green
```

Green reproduces Red on the accepted Red commit and runs the same focused selection on the implementation commit. It must execute and pass all accepted test IDs with no infrastructure errors, and the diff must stay in the implementer and test write scopes; an edit to an existing test passes when every accepted test passes, and a new test file or ID needs a Red. Tests inherited through a merge from the verified default branch (fetched from the repository's clone URL) do not count as implementer edits: each merge's test paths must match Git's clean replay or resolve a conflict Git reported on them, as in [resume-review](operations.md#resume-review-after-a-push), and Green also runs the tests the merge brought in. Edits beyond Git's clean replay, including conflict resolutions, count like other edits. Ledgers recorded with an expected list keep working. The ledger records Green after validation succeeds. Push the exact commit and publish a normal ready-for-review PR after completing the accepted scope and documentation, then synchronize it with `grait orchestrator sync --pr N`. CI can start from the published PR. Review waits for the configured checks to pass on its current head. Drafts are only for explicitly user-requested work in progress or early feedback; use `grait orchestrator ready-pr --pr N` after finishing such a draft. A different head needs fresh evidence.

## Test corrections

An implementer with a contract-based test concern commits its allowed production changes and returns ownership:

```sh
grait orchestrator handoff --issue 123 --reason 'Acceptance criterion, expected behavior, observed behavior, and requested clarification'
```

All tests green on the head means done; a Red is needed only for new tests. The verifier decides on the net change since the accepted snapshot, not on each commit. An implementer edit to an existing accepted test or fixture does not block Green, a handoff, or `resume-review` when every accepted test, including every test ID recorded as failing at Red, passes on the head; an accepted test left failing refuses Green with its ID. Edits made inside a merge commit, conflict resolutions included, or after a merge from the verified default branch count the same way; an ID that either side of the merge already had is not new. A new test file or a new test ID, including a renamed test, needs a Red, and the refusal says so. Green already refuses a missing Red ID. Protected paths stay refused.

A correction cycle (cycle 2 or later, tester-owned) that adds no test ID closes with `grait orchestrator verify --issue 123 --phase green` alone, including when it edits existing tests. Green reruns the earlier accepted Red head, must pass every Red ID, and also runs the tests a merge brought in. The closing ledger keeps the earlier accepted Red head and test selection, so `resume-review` accepts a later push. This applies to cycles that `next` started after a review or a failed check. When such a cycle needs a production fix, the tester commits any test edits and hands off without a Red:

```sh
grait orchestrator handoff --issue 123 --reason 'Production fix needed and the failing test ID'
```

The implementer then owns the cycle under the accepted Red IDs and closes it with Green. A tester handoff that adds a test ID is refused and asks for a Red. Ledgers that recorded a `behavior-preserving:` declaration in an earlier release still load.

A rewrite of the branch history (for example after a rescope) is accepted at a tester-owned Red when the recorded head is no longer an ancestor, the recorded baseline still is, and the central repository (the clone URL) has no branch of this name. Any central branch of that name counts as published, whatever commit it holds. The lookup is made each time and nothing about it is stored in the ledger. The verifier then discards the evidence and accepted Red bound to the dropped head, so a fresh Red is required before Green can close the cycle. A published branch, or a rewrite while the implementer owns the cycle, is rejected.

The tester independently evaluates that reason. It may revise tests but never production; production fixes go to the implementer. Unresolved disagreement returns to triage or a human. The next Red uses the known Green baseline and checks only the new owner's changes for scope. Never weaken an assertion to bypass a failure. TDD handoffs are bounded to ten cycles; review rounds retain their separate lifetime limit.

After an agent review calls for fixes or GitHub records an effective **Request changes** review on the current PR head, `grait orchestrator next --issue N --pr N` starts a new tester-first cycle at the accepted Green commit. A current GitHub changes request can start that cycle after an agent approves the same commit. When a configured check completes with a `failure` conclusion on an open, ready PR's exact Green head, or `resume-review` refused Green on a pushed head, add `--ci` to start an incremental correction before formal review; the refusal prints the exact command. The next candidate needs Red only when the cycle adds test IDs; otherwise Green alone closes it. CI then runs on the new head. The existing handoff limit applies. Incremental work remains Review; redesign first reacquires In Progress capacity. Every stage checks pause state and current claim. A reasoned triage exemption can skip testing only when the accepted assessment explicitly declares testing inapplicable.

## Public feedback boundary

The Node adapter withholds raw assertion messages, stacks, source snippets, and complex objects. A tester may opt into a bounded `publicObservation` on the original assertion error, containing `operator`, `expected`, and `observed` scalar values for public behavior. Ordinary assertion `actual`/`expected` remain private. Other adapters must apply the same policy. These rules preserve independent reasoning; local prompts and worktrees are not a technical confidentiality boundary between arbitrary processes owned by the same user.
