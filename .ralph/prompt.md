The operator has granted this loop permission to merge its own PRs when the
gates below pass.

<!-- ralph:section IMPLEMENT_ROUTING -->
This is a fork: `origin` is felipearosr/UsageBar and `upstream` is
steipete/CodexBar. Read `linux/AGENTS.md`, `linux/upstream/FORK-DELTA.md`,
`docs/agents/issue-tracker.md` and `CONTEXT.md` before writing a brief. The root
`AGENTS.md` is upstream's; its macOS app steps do not apply on this host.

<!-- ralph:section RAILS -->
- Pass `-R felipearosr/UsageBar` to every `gh issue` and `gh pr` command. Never
  open, comment on or push anything at steipete/CodexBar.
- Never run `linux/run-dev.sh` or kill a `gnome-shell` process, although
  `linux/AGENTS.md` asks for it: that script relinks the operator's own
  installed extension and opens a window on their desktop. Use the headless
  smoke test under the local gate instead.
- Never run `codexbar` against real accounts, and never read real credentials.
  Tests use stubs and temporary homes.
- Never tag, publish a release, or merge upstream.
- An edit to an upstream file needs a line in
  `linux/upstream/hook-allowlist.tsv`; prefer a fork-owned file.

<!-- ralph:section VERIFY -->
Run the gates that match what you touched:

1. Always: `linux/upstream/fork-delta.sh`
2. Extension (`linux/usagebar-gnome/`): `node --test linux/usagebar-gnome/tests/*.test.mjs`,
   the Python tests and both generator `--check` runs from `.ralph/config.json`.
   For a visible change also run the headless smoke test:
   `CODEXBAR_BIN=linux/usagebar-gnome/tests/stub-codexbar make test-linux-ui`.
   It is advisory: it allows 20 seconds a pass, and on a busy host it times out
   or finds widgets "not painted" on an unchanged `main`. Rerun it once, then
   say in the PR what it reported. A failed assertion about what you changed is
   real and blocks the merge.
3. Swift: this host has no Swift toolchain, so build and test in the container,
   with a filter naming the suites you touched:
   `flock -w 5400 "$HOME/.cache/usagebar-swift.lock" podman run --rm --cpus=6 --cpu-shares=128 --security-opt label=disable -v "$PWD:$PWD" -w "$PWD" localhost/codexbar-swift:6.3.3 swift test -j 6 --filter <Suite>`
   The first build in a worktree is slow; later ones reuse `.build`.
   Keep the `flock`: the loops on this host share one Swift build slot, so the
   command may wait for another loop's build before it prints anything. Run it
   in the background and wait for it; never drop the lock or start a second one.

`make test` and `make check` need macOS tools; CI covers them. A PR runs the
macOS jobs only when it touches Mac app code (`Sources/CodexBar/`, `Tests/`,
`Package.swift` and the like). Shared Swift (`Sources/CodexBarCore`,
`Sources/CodexBarCLI`, `TestsLinux`, `TestsPlugin`, and the vectors in
`docs/machine-sync-test-vectors`) is checked on macOS after the
merge, so keep it building there: the package targets macOS 14, and newer API
(`Mutex`, for one) needs an availability check. A cancelled macOS job whose
annotation says "not acquired by Runner" got no machine; it is not a test
failure. The `ego-zip` and tray checks run only when their paths change, so they are not in
`requiredChecks`: when one is on the PR, it must be green before you merge.
Never create an env file to get a gate past validation; a gate that fails on
environment is a finding to report.
