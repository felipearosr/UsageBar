# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### Sakana and WorkBuddy plugin tests fail on the Linux CI jobs (2026-12-24)
<!-- learning: linux-plugin-tests-time-out-under-load -->
- **Seen:** 2026-12-24, step "Swift Test (Linux only)" of `build-linux-cli`, on linux-arm64 and linux-x64, on diffs that touch no plugin file. PR #237: run 51590891839 (arm64, `SakanaPluginTests.swift:21,60,61,62,287`, `WorkBuddyPluginTests.swift:200`), run 51603910816 (arm64, WorkBuddy :200, 15.34 s against 15 s), run 51613698815 (arm64, the same Sakana lines, `ProviderPluginOptionalPOSTTests.swift:37`, `ProviderPluginTransportTests.swift:278,279`); x64 passed on the last one. `main`: 51608802801 (x64, the same five Sakana lines), 51560399102 (x64, WorkBuddy :200, Transport :248), 51556569429 (Sakana, OptionalPOST :37 and :46, WorkBuddy :200, Abacus :133), 51544990687 (arm64, Sakana :21, :287). PR #244 run 51600504762: WorkBuddy :200, then `ProviderPluginOptionalRequestTests.swift:100`. The journals of #149 and #150 record the same, green on a re-run. Likely cause: wall-clock budgets on a loaded runner (`swift test --parallel`), read from the code and not reproduced. #223 and the fix for #228 made only single neighbouring tests deterministic.
- **Workaround:** if every failure is a wall-clock check in one of these files and the diff touches no plugin code, treat it as a flake, not a strike. Wait for the run to finish, then re-run its failed jobs once with `ci-log.ts <run-url> --rerun`.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/247
- **Change:** in those tests only, stop racing the real clock. In `SakanaPluginTests` (the tests at lines 21, 60 and 287), `ProviderPluginOptionalPOSTTests` (37, 46) and `ProviderPluginOptionalRequestTests` (100), use the `waitForOptionalDeadline` seam of `ProviderPluginContextOptions`, as `SakanaPluginTests.swift:83` already does, so the collection budget cannot expire before the optional response. In `ProviderPluginTransportTests` (278), make the handler wait until it is cancelled instead of sleeping 5 s. In `WorkBuddyPluginTests` (200), replace the 15 s elapsed-time bound with a check that does not depend on runner load. Check Abacus :133 and Transport :248 for the same cause. The files are upstream's, so send the change upstream or add them to `linux/upstream/hook-allowlist.tsv`.
- **Verify:** the full `swift test --parallel` Linux suite passes on repeated linux-arm64 and linux-x64 CI runs, and each changed test still passes with a delay added before its optional request or handler starts.
- **Seen again:** 2026-12-24
- **Seen again:** 2026-12-24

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
