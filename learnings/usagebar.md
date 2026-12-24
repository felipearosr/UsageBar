# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### SwiftFormat does not run on PRs that touch only shared or CLI Swift, so format errors land on main (2026-12-24)
<!-- learning: swiftformat-skipped-on-shared-swift-prs -->
- **Seen:** PR #250 changed only `Sources/CodexBarCLI/CLICodexAccountsAdd.swift` and a `TestsLinux` file and merged green. On main, run 51645968034 at ebe19c396, `swift-test-macos (0, 2)` then failed SwiftFormat 0.63.0 at lines 85-88 of that file. The check is `lint.sh lint-macos`, which runs only in macOS shard 0, and such a PR starts no macOS shard. PR #237 carries the fix.
- **Workaround:** before a PR that touches Swift, install SwiftFormat with `./Scripts/install_lint_tools.sh swiftformat` (it has a Linux binary) and lint the changed files. A SwiftFormat failure in shard 0 on a file the PR does not touch comes from main: PR CI builds the merge with main.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/251
- **Change:** in `.github/workflows/ci.yml`, make the Linux `lint` job install SwiftFormat and run its lint mode over the same paths as `lint.sh lint-macos`, so every PR gets the check.
- **Verify:** a PR that adds one SwiftFormat violation to a file in `Sources/CodexBarCLI` gets a red `lint` job, and the same PR without it is green.

### GitHub has no macOS arm64 runner, and the CI gate goes red with no test run (2026-12-23)
<!-- learning: github-macos-runner-capacity-reds-ci -->
- **Seen:** PR #211, run 51383020615, attempts 1 and 2 on 2026-12-23: `swift-build-macos-compatibility` and `swift-test-macos (0, 2)` cancelled with "The job was not acquired by Runner of type hosted even after multiple attempts". `lint-build-test` failed only because of them.
- **Workaround:** read the cancelled jobs' annotations (`gh api repos/<owner>/<repo>/check-runs/<job-id>/annotations`). With that message and no steps run, it is an infrastructure flake, not the diff. Re-run once; if it is red the same way again, end RETRY_LATER and let a later iteration re-run it.
- **Fix:** no issue yet
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24

## Fixed: kept for context















| Problem | Fixed by |
| --- | --- |
| The GNOME UI smoke fails on main since serve got its memory limit | #226 |
| A real-sleep plugin test fails on the arm64 Linux CI job under load | #223 |
| GitHub cancels macOS jobs it cannot find a runner for | #225 |
| The Sakana late-optional-response plugin test fails on Linux CI under load | #229 |
| Two GNOME UI smokes on one host change each other's panel settings | #232 |
| The GNOME UI smoke's stale-dashboard paint checks fail on a loaded host | #238 |
| Sakana and WorkBuddy plugin tests fail on the Linux CI jobs | #248 |
| The codex-accounts add hangup test fails now and then with status 1 instead of 129 | #250 |
