# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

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
