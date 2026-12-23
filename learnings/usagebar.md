# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### The GNOME UI smoke fails on main since serve got its memory limit (2026-12-23)
<!-- learning: ui-smoke-red-since-serve-memory-limit -->
- **Seen:** 2026-12-23, first pass of `test-linux-ui` with the stub CLI and a 40 to 45 s wait instead of 20 s. main at d8e9a56f8 (#221) failed 3 of 3; its parent 5ff1c373a passed (137 assertions); PR #218 rebased on d8e9a56f8 failed 3 of 3, and passed 2 of 2 with only `limitedArgv` returning `argv` unchanged. It ends as "Timed out waiting for the UsageBar UI smoke result" after `JS ERROR: TypeError: can't access property "emit", crowded.scopeItems.get(...) is undefined`, or as failed sync assertions ("stale sync data shows the Machines-tab banner", "Providers tab has a Machine picker"). The pass without Machine Sync still passes.
- **Workaround:** do not blame host load or your diff for these failures on a branch that contains d8e9a56f8. To check a visible change, run the smoke on a scratch copy of the tree whose `servelimit.js` `limitedArgv` returns `argv` unchanged, and say so in the PR. Any other failed assertion is real.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/224
- **Change:** the likely cause, not confirmed, is that serve now starts after a `systemd-run` trial, so its real unpaired `/sync/status` answer arrives while the smoke is using injected sync data and replaces it. Make the smoke in `extension.js` (`_scheduleUISmoke`) wait for serve's first sync answer, or ignore live sync answers, before it injects its own. Also make the click handlers after `capture(...)` report a thrown error through `done(error)`, so a failure is not shown as a timeout.
- **Verify:** `CODEXBAR_BIN=linux/usagebar-gnome/tests/stub-codexbar make test-linux-ui` passes its first pass three times in a row on main with `servelimit.js` unchanged.

### A real-sleep plugin test fails on the arm64 Linux CI job under load (2026-12-23)
<!-- learning: plugin-optional-request-timing-flake -->
- **Seen:** two tests, on both Linux jobs (linux-arm64 and linux-x64), all 2026-12-23 unless noted. (1) `ProviderPluginOptionalRequestTests.swift:60`, "slow primary keeps a secondary that completed after the collection budget" (.quickJS), expected `ready`: linux-arm64 on PR #218 run 51411097823 attempts 1 and 2 (6.9 s and 7.7 s), `remi/139-status-snapshot` run 51413853148 (6.7 s), `rafa/146-hook-budget` run 51405785137 (5.0 s); linux-x64 on PR #226 run 51444509419 attempt 2 (5.9 s). (2) `SakanaPluginTests.swift:76`, "quick optional response can arrive after primary within shared budget" (.quickJS), Balance nil: linux-x64 on PR #226 run 51444509419 attempt 1 (9.3 s), and linux-arm64 on `felipearosr/fresnel-setup` run 51079646847, together with test 1. Neither #218 nor #226 touches plugin code. Test 1 needs a 1 s optional sleep to finish before a 2 s primary sleep; the two start in separate tasks, so a late start or wake-up under the full parallel run can swap them. Test 2 needs a 500 ms delay to fit a shared budget. Both mechanisms are read from the code, not reproduced.
- **Workaround:** a known flake, not the diff, for either test on either Linux job, when the diff leaves plugin code alone. Follow the flake rule: re-run the failed jobs once in an iteration, and end `RETRY_LATER` if it is red again.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/222
- **Change:** in test 1, stop relying on two independent sleeps for the order. Have the primary's transport handler wait for a signal that the optional handler has returned, then sleep 1 s before it responds, and keep the optional handler's 1 s sleep so it still finishes after the 200 ms production budget. The file is upstream's, so either send the change upstream or add it to `linux/upstream/hook-allowlist.tsv`. PR #223 does this for test 1 only; test 2 is still open and needs its own change.
- **Verify:** `swift test --parallel` (the full Linux suite) passes both tests on repeated linux-arm64 and linux-x64 CI runs, and `swift test --filter ProviderPluginOptionalRequestTests` passes with a delay added before the optional request starts, which fails the current version.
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
- **Workaround:** `ci-log.ts` shows only "log unreadable: HTTP 404", so read the reason with `gh api repos/felipearosr/UsageBar/check-runs/<job-id>/annotations`. If it is this message, change no code. Before re-running, look at the macOS jobs of other branches' newest CI runs (`gh api repos/felipearosr/UsageBar/actions/runs/<run-id>/jobs`): if none has a `runner_name`, end `RETRY_LATER` without a re-run, since each cancelled one counts towards the block at the fourth. One that started is not enough: at 16:57Z two were running while 12 more were queued, and one of those was cancelled unassigned at 16:56Z. Count the macOS jobs queued with no runner across all active runs; with more than about two, end `RETRY_LATER` too. Otherwise re-run with `gh run rerun <run-id> --failed -R felipearosr/UsageBar`. A macOS job that printed a log is a real result; read it. An empty queue at push time is no guarantee either: PR #209 pushed at 18:19Z on 2026-12-23 with nothing queued, two of its three macOS jobs started within seconds, and shard 0 was cancelled unassigned after 39 minutes (run 51404959953). Check PR #225 first (open at 21:45Z on 2026-12-23): once it is merged, a PR that touches only shared Swift skips the macOS jobs, but only on a new commit, so rebase on main and push instead of re-running the old run.
- **Fix:** PR #225 (felipearosr/UsageBar), which needs macOS jobs on a PR only when it touches Mac app code.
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
- **Seen again:** 2026-12-23
- **Seen again:** 2026-12-23
