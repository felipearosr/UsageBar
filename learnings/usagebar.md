# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### The GNOME UI smoke's stale-dashboard paint checks fail on a loaded host (2026-12-23)
<!-- learning: ui-smoke-stale-dashboard-paint-race -->
- **Seen:** #227 / PR #232, 2026-12-23. In two of six full `make test-linux-ui` runs, with host load at 82 to 88, exactly three checks failed: "stale dashboard is painted", "dashboard sync banner is painted" and "short Coverage note is painted". Each widget was visible, mapped and sized, but its position read `x: null, y: null`. The diff touched only the smoke's config directory. Not reproduced on an unchanged `main`.
- **Workaround:** when only these three checks fail with a null position, rerun the smoke once at lower load. It is not evidence about the diff unless the diff touches the cost dashboard.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/234
- **Change:** in `extension.js`'s `dashboardSyncStep`, replace the fixed `later(300, …)` before the 90-day range click with a bounded wait until the rebuilt spend row has an allocation, then a bounded wait until the panel has a finite position before the paint checks. The cause is inferred from the code and the null positions: the click places the panel by a row that has no layout yet.
- **Verify:** with the host loaded (for example `stress-ng --cpu 0`, or several smokes at once), run the full smoke repeatedly before and after the change; the three checks fail with null positions before it and pass in at least six consecutive runs after it.

### GitHub has no macOS arm64 runner, and the CI gate goes red with no test run (2026-12-23)
<!-- learning: github-macos-runner-capacity-reds-ci -->
- **Seen:** PR #211, run 51383020615, attempts 1 and 2 on 2026-12-23: `swift-build-macos-compatibility` and `swift-test-macos (0, 2)` cancelled with "The job was not acquired by Runner of type hosted even after multiple attempts". `lint-build-test` failed only because of them.
- **Workaround:** read the cancelled jobs' annotations (`gh api repos/<owner>/<repo>/check-runs/<job-id>/annotations`). With that message and no steps run, it is an infrastructure flake, not the diff. Re-run once; if it is red the same way again, end RETRY_LATER and let a later iteration re-run it.
- **Fix:** no issue yet

## Fixed: kept for context









| Problem | Fixed by |
| --- | --- |
| The GNOME UI smoke fails on main since serve got its memory limit | #226 |
| A real-sleep plugin test fails on the arm64 Linux CI job under load | #223 |
| GitHub cancels macOS jobs it cannot find a runner for | #225 |
| The Sakana late-optional-response plugin test fails on Linux CI under load | #229 |
| Two GNOME UI smokes on one host change each other's panel settings | #232 |
