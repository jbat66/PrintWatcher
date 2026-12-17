# PrintWatcher release policy

- Every completed logical change must receive a new app version and matching annotated Git tag. Include `VERSION` in the same commit as the change. Do not reuse or move an existing release tag.
- Use exactly `vYYYY.MM.DD.I`. Use the user's date in `America/Denver`, zero-pad month/day, and start the daily increment at 1. Check both local and origin tags and `VERSION`; choose one greater than the highest increment for that date.
- Keep the leading `v` in `VERSION`, the Git tag, Docker image tag, and app display. Do not prepend a second `v` in the UI.
- For work authorized for publication, push the change commit and its matching tag. The tag-triggered Build and Publish workflow publishes GHCR `latest`, the exact version tag, and a GitHub release. Verify tests, the workflow result, and the published image revision/version before reporting completion.
- `main` pushes run CI without publishing a container. Avoid publishing an intermediate change under an old version.

## Test branch publishing exception

- On `codex/prusa-camera-restart-test`, publish the test channel rather than the stable channel. The user's test-channel instruction takes precedence over the stable `latest` publishing rule above.
- Keep the date-based VERSION and matching annotated tag policy. Start test-tag annotations with `Test release:` and push the branch and its matching tag atomically.
- `Build and Publish Test` publishes GHCR `test` and the exact version image, then creates a GitHub prerelease. It must never move GHCR `latest` or mark a test release as the latest stable GitHub release.
- Stable publishing skips `Test release:` tags even if their commits are later merged into main.
- Verify the test workflow, published test/version image revision and version, prerelease, and unchanged stable `latest` before reporting completion. See `.github/TEST_RELEASES.md`.

## Settings-menu test channel

- On `codex/testmenu`, publish only `ghcr.io/jbat66/printwatcher:testmenu` and the exact date-based version tag using `testmenu.yaml`. Never change `latest` or the existing camera test channel.
- Create the requested annotated `testmenu` Git tag for the initial preview, alongside the matching annotated version tag. Both annotations start with `Test release:`. Do not move or reuse either Git tag.
- Push the branch and both initial tags atomically. Later preview updates use new date-based version tags, while the Docker `:testmenu` tag follows the branch.
