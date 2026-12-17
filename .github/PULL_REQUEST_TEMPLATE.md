## Outcome

<!-- Explain the problem and resulting behavior. -->

Closes #ISSUE_NUMBER

## Validation

<!-- List commands run and results, including checks that could not run and why.
Report application and GRAIT tooling checks separately when both apply.
Attach screenshots for visual changes. -->

## Risks and rollout

<!-- Note compatibility, configuration, migrations, or operational impact. Write "None" if applicable. -->

## Package release

<!-- Keep one option. The primary contributor chooses the version and explains the bump when releasing. -->

- **No release needed** only when the built CLI bundle and the shipped agent instructions (skills, generated harness adapters, delivered policy) are unchanged from the latest release, such as a docs-only chore. Explain why they are unaffected.
- **Release with this PR** for any change to the built CLI bundle, the shipped agent instructions, or other public behavior or installed artifacts, including refactors. CI requires the bump and has no opt-out. Give the version and your reason for choosing patch, minor, or major. Follow the [package release procedure](https://github.com/rodush/grait/blob/main/docs/grait-development.md#decide-and-prepare-a-package-release) to update both manifests, regenerate the bundle, and verify the packed files.

## Checklist

- [ ] Issue acceptance criteria are met.
- [ ] Relevant tests, documentation, and example configuration are updated.
- [ ] No secrets or private data are included.
