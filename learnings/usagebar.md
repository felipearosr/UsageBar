# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### GitHub cancels macOS jobs it cannot find a runner for (2026-12-23)
<!-- learning: macos-hosted-runner-capacity -->
- **Seen:** PR #209, runs 51358778638 and 51363646381 (attempts 1 and 2), 2026-12-23 14:41Z to 16:12Z. `swift-build-macos-compatibility` or `swift-test-macos` ended `cancelled` after 15 minutes with no log; the annotation reads "The job was not acquired by Runner of type hosted even after multiple attempts". `lint-build-test` then goes red as the aggregate. Other macOS jobs did run in the same period, so capacity was short rather than gone.
- **Workaround:** `ci-log.ts` shows only "log unreadable: HTTP 404", so read the reason with `gh api repos/felipearosr/UsageBar/check-runs/<job-id>/annotations`. If it is this message, change no code: re-run the failed jobs once, and if it repeats end `RETRY_LATER` and re-run later with `gh run rerun <run-id> --failed -R felipearosr/UsageBar`. A macOS job that printed a log is a real result; read it.
- **Fix:** no issue yet
- **Seen again:** 2026-12-23
