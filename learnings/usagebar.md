# usagebar learnings

Lessons from running Ralph on usagebar. See `README.md` for how learnings are split.

## Open: fix these

### Two GNOME UI smokes on one host change each other's panel settings (2026-12-23)
<!-- learning: ui-smoke-shared-dconf-database -->
- **Seen:** #145 / PR #218, 2026-12-23 23:56Z. `make test-linux-ui` failed "panel position left-start places the indicator" and "opencodego panel chip shows its name" in its no-logos pass (20:56:56 to 20:57:14 local) while another loop's default pass ran (20:56:55 to 20:57:13). `linux/test-devkit-ui.sh:64` gives every run the same `user-db:codexbar_ui_smoke`, so both shells read and write `~/.config/dconf/codexbar_ui_smoke`. With a separate `XDG_CONFIG_HOME` per pass, all passes were green, five at a time. The overlap and the shared file are observed; the failure was not reproduced on purpose. It may also explain the one "left-start popover" failure journalled for #224.
- **Workaround:** run the smoke as `XDG_CONFIG_HOME=$(mktemp -d) CODEXBAR_BIN=linux/usagebar-gnome/tests/stub-codexbar make test-linux-ui`. A panel-position or panel-chip failure without it, while another smoke runs, is not evidence about the diff.
- **Fix:** https://github.com/felipearosr/UsageBar/issues/227
- **Change:** in `linux/test-devkit-ui.sh`, export an `XDG_CONFIG_HOME` inside the run's own artifact directory, as it already does for `XDG_DATA_HOME`.
- **Verify:** two `linux/test-devkit-ui.sh` runs started together both pass, and `~/.config/dconf/codexbar_ui_smoke` is not modified by either.
- **Seen again:** 2026-12-24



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
