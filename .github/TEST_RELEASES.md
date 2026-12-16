# Test container releases

The `codex/prusa-camera-restart-test` branch automatically publishes `ghcr.io/jbat66/printwatcher:test`. The app version and exact version image tag retain the normal `vYYYY.MM.DD.I` format.

1. Choose the next unused version using the America/Denver date and checking local tags, origin tags, and VERSION across stable and test releases.
2. Include VERSION in the logical change commit on the test branch.
3. Create a matching annotated tag whose annotation starts with `Test release:`.
4. Push the branch and tag in one atomic operation. For example, after committing version `v2026.12.16.4`:

```powershell
git tag -a v2026.12.16.4 -m "Test release: v2026.12.16.4 - automatic test container publishing"
git push --atomic origin codex/prusa-camera-restart-test refs/tags/v2026.12.16.4
```

The branch-triggered **Build and Publish Test** workflow checks the annotated tag against the change commit, runs browser tests and Go race tests, publishes `:test` and the exact version image, smoke-tests it, and creates a GitHub prerelease. A commit pushed without its matching version tag fails publication until a correctly tagged branch push or workflow rerun is made. This prevents overwriting an existing version image with an intermediate change.

The stable **Build and Publish** workflow skips tags annotated `Test release:` and commits outside main. Keep the `Test release:` annotation on every test tag, including if that code is later merged into main. A new stable release uses a new version and an ordinary release annotation.

Verify workflow success, the published image version/revision, and the GitHub prerelease before reporting a completed test release. Verify that `:latest` still points to the stable release. Unraid users select `:test` once and use container updates for later builds. Publishing an image does not automatically install it in Unraid.
