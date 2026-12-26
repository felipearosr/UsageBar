# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### The Linux Swift test process hangs with no output until the job's 20 min limit (2026-12-24)
<!-- learning: linux-swift-test-process-hangs -->
- **Seen:** 2026-12-24, `build-linux-cli (linux-x64)`, step `Swift Test (Linux only)`, on two branches. PR #252, run 51664430220, job 159701292176: no output from 15 s into the step until the job was cancelled. Branch rosa/136, run 51648067851, job 159646882500: silent from about 27 s in. No test had failed. In both, ProcessOwnershipReaperTests, ProviderPluginRuntimeTests, AbacusPluginTests and ClaudeWebManualCookieLinuxTests were unfinished. The cause is unknown.
- **Workaround:** if the log shows this silence and no failed test, treat it as a timeout flake: re-run the failed jobs once with `ci-log.ts --pr <pr> --rerun`. PR #252 went green on that re-run with the same head.
- **Fix:** no issue yet
- **Seen again:** 2026-12-26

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
| SwiftFormat does not run on PRs that touch only shared or CLI Swift, so format errors land on main | #252 |
