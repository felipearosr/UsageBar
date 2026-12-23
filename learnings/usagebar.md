# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### A real-sleep plugin test fails on the arm64 Linux CI job under load (2026-12-23)
<!-- learning: plugin-optional-request-timing-flake -->
- **Seen:** `ProviderPluginOptionalRequestTests.swift:60`, "slow primary keeps a secondary that completed after the collection budget" (.quickJS), expected `ready`, in job build-linux-cli (linux-arm64) on three branches on 2026-12-23: PR #218 run 51411097823 attempts 1 and 2 (6.9 s and 7.7 s), `remi/139-status-snapshot` run 51413853148 (6.7 s), `rafa/146-hook-budget` run 51405785137 (5.0 s). Other arm64 runs that day passed it, and x64 passed it on #218. #218 does not touch plugin code. The test needs a 1 s optional sleep to finish before a 2 s primary sleep; the two start in separate tasks, so a late start or wake-up under the full parallel run can swap them. That mechanism is read from the code, not reproduced.
- **Workaround:** a known flake, not the diff, when the diff leaves plugin code alone. Follow the flake rule: re-run the failed jobs once in an iteration, and end `RETRY_LATER` if it is red again.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/222
- **Change:** in that test, stop relying on two independent sleeps for the order. Have the primary's transport handler wait for a signal that the optional handler has returned, then sleep 1 s before it responds, and keep the optional handler's 1 s sleep so it still finishes after the 200 ms production budget. The file is upstream's, so either send the change upstream or add it to `linux/upstream/hook-allowlist.tsv`.
- **Verify:** `swift test --parallel` (the full Linux suite) passes this test on repeated linux-arm64 CI runs, and `swift test --filter ProviderPluginOptionalRequestTests` passes with a delay added before the optional request starts, which fails the current version.
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23

### GitHub has no macOS arm64 runner, and the CI gate goes red with no test run (2026-12-23)
<!-- learning: github-macos-runner-capacity-reds-ci -->
- **Seen:** PR #211, run 51383020615, attempts 1 and 2 on 2026-12-23: `swift-build-macos-compatibility` and `swift-test-macos (0, 2)` cancelled with "The job was not acquired by Runner of type hosted even after multiple attempts". `lint-build-test` failed only because of them.
- **Workaround:** read the cancelled jobs' annotations (`gh api repos/<owner>/<repo>/check-runs/<job-id>/annotations`). With that message and no steps run, it is an infrastructure flake, not the diff. Re-run once; if it is red the same way again, end RETRY_LATER and let a later iteration re-run it.
- **Fix:** no issue yet

### GitHub cancels macOS jobs it cannot find a runner for (2026-12-23)
<!-- learning: macos-hosted-runner-capacity -->
- **Seen:** PR #209, runs 51358778638 and 51363646381 (attempts 1 to 3), and main's run 51379235514, 2026-12-23 14:41Z to 16:36Z. `swift-build-macos-compatibility` or `swift-test-macos` ended `cancelled` after 15 minutes with no log; the annotation reads "The job was not acquired by Runner of type hosted even after multiple attempts". `lint-build-test` then goes red as the aggregate. No macOS job in the repo got a runner between 15:14Z and 16:45Z, while GitHub's status page showed Actions as operational.
- **Workaround:** `ci-log.ts` shows only "log unreadable: HTTP 404", so read the reason with `gh api repos/felipearosr/UsageBar/check-runs/<job-id>/annotations`. If it is this message, change no code. Before re-running, look at the macOS jobs of other branches' newest CI runs (`gh api repos/felipearosr/UsageBar/actions/runs/<run-id>/jobs`): if none has a `runner_name`, end `RETRY_LATER` without a re-run, since each cancelled one counts towards the block at the fourth. One that started is not enough: at 16:57Z two were running while 12 more were queued, and one of those was cancelled unassigned at 16:56Z. Count the macOS jobs queued with no runner across all active runs; with more than about two, end `RETRY_LATER` too. Otherwise re-run with `gh run rerun <run-id> --failed -R felipearosr/UsageBar`. A macOS job that printed a log is a real result; read it. An empty queue at push time is no guarantee either: PR #209 pushed at 18:19Z on 2026-12-23 with nothing queued, two of its three macOS jobs started within seconds, and shard 0 was cancelled unassigned after 39 minutes (run 51404959953).
- **Fix:** no issue yet
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
