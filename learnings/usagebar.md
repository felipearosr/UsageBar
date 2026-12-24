# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### The codex-accounts add hangup test fails now and then with status 1 instead of 129 (2026-12-24)
<!-- learning: codex-accounts-add-hangup-exit-race -->
- **Seen:** PR #237, run 51635210717 attempt 1, build-linux-cli (linux-x64), `CodexAccountAddLinuxTests.swift:306` "closing the terminal mid-login removes the new home, credential and all": `(process.terminationStatus → 1) == (128 + SIGHUP → 129)`. The PR touches neither the test nor the command. Reproduced on 2026-12-24 at e281146b1 in the Swift container with 2 CPUs and 6 copies in parallel: 9 of 587 test runs failed, and in 1110 direct hangups the helper was killed by signal 1 in 17 and exited 129 in the rest. The new home was removed every time, so only the exit status is wrong.
- **Workaround:** a red with only this test at line 306 and status 1 is a flake, not the diff. Re-run the failed jobs once.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/249
- **Change:** in `forkRunCodexAccounts` (`Sources/CodexBarCLI/CLICodexAccountsAdd.swift`), `restore()` puts SIGHUP and SIGTERM back to their default action as soon as `add()` returns. The likely cause is that the helper's own copy of the hangup is still pending then and kills it before `platformExit(128 + signal)`. Keep the no-op handlers until the process exits: the command exits right after, so drop the restore, or restore only after a pending hangup has been consumed. Do not loosen the test's expected status.
- **Verify:** in the Swift container with `--cpus=2`, run 6 parallel loops of `.build/x86_64-unknown-linux-gnu/debug/CodexBarPackageTests.xctest --testing-library swift-testing --filter "closing the terminal"` for 70 seconds. All runs pass (about 580 runs; before the fix about 1.5% fail). `swift test --filter CodexAccountAddLinuxTests` passes.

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
