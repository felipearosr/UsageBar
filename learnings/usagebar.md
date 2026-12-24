# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### Sakana and WorkBuddy plugin tests fail on the Linux CI jobs (2026-12-24)
<!-- learning: linux-plugin-tests-time-out-under-load -->
- **Seen:** 2026-12-24, step "Swift Test (Linux only)" of `build-linux-cli`, on diffs that touch no plugin file. PR #237 run 51590891839 (linux-arm64; linux-x64 passed on the same head): `SakanaPluginTests.swift:21,60,61,62,287` (optional GET details nil) and `WorkBuddyPluginTests.swift:200` (15.9 s against a 15 s limit). `main` run 51544990687 (linux-arm64): Sakana :21 and :287. The journals of #149 (run 51536512706, attempt 1) and #150 (run 51546171515, attempt 1) record the same, and both went green on a re-run. The likely cause is wall-clock budgets on a loaded runner (`swift test --parallel`); that is not proven. PR #244 run 51600504762 (linux-x64) went red twice on one head with a different test each time: attempt 1 `WorkBuddyPluginTests.swift:200`, attempt 2 `ProviderPluginOptionalRequestTests.swift:100` (sleeps of 3 s and 4 s against a 2 s budget, 9.6 s taken). #223 replaced the sleeps in the neighbouring test (line 60), not in this one.
- **Workaround:** if every failure is a wall-clock check in one of these files and the diff touches no plugin code, treat it as a flake, not a strike. Wait for the run to finish, then re-run its failed jobs once with `ci-log.ts <run-url> --rerun`.
- **Fix:** no issue yet

### GitHub has no macOS arm64 runner, and the CI gate goes red with no test run (2026-12-23)
<!-- learning: github-macos-runner-capacity-reds-ci -->
- **Seen:** PR #211, run 51383020615, attempts 1 and 2 on 2026-12-23: `swift-build-macos-compatibility` and `swift-test-macos (0, 2)` cancelled with "The job was not acquired by Runner of type hosted even after multiple attempts". `lint-build-test` failed only because of them.
- **Workaround:** read the cancelled jobs' annotations (`gh api repos/<owner>/<repo>/check-runs/<job-id>/annotations`). With that message and no steps run, it is an infrastructure flake, not the diff. Re-run once; if it is red the same way again, end RETRY_LATER and let a later iteration re-run it.
- **Fix:** no issue yet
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
