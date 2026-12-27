#!/usr/bin/env bash
# UsageBar fork-only lint checks (fork-owned).
#
# Upstream's Scripts/lint.sh calls this from run_portable_checks through a
# single hook line, so `make check`, `make lint` and CI's `lint.sh lint-linux`
# run it. Add fork checks here instead of editing Scripts/lint.sh.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

check_machine_sync_vectors() {
  node --test "${ROOT_DIR}/docs/machine-sync-test-vectors/reference.test.mjs"
  node "${ROOT_DIR}/docs/machine-sync-test-vectors/reference.mjs" --check
}

# The capability copies must match the CLICapability enum.
check_capabilities() {
  python3 "${ROOT_DIR}/linux/usagebar-gnome/tools/gen-capabilities.py" --check
}

# Upstream runs SwiftFormat only in `lint.sh lint-macos`, and a PR that touches only shared or CLI Swift starts no
# macOS shard, so its format errors would land on main (#251). Same version, config and paths as lint.sh's
# run_swiftformat_lint, which already covers macOS.
check_swift_format() {
  [[ "$(uname -s)" == Linux ]] || return 0
  "${ROOT_DIR}/Scripts/install_lint_tools.sh" swiftformat
  # One file at a time per CPU. SwiftFormat formats all the files it is given at once, and fails a file when a rule
  # takes more wall-clock time than its size allows ("rule timed out"), so a busy machine fails big files. --verbose is
  # its only switch for one file at a time. Parallel batches would race on the cache file.
  # sed cuts the banner and progress text, not whole lines: parallel output can join it to a violation.
  (
    cd "$ROOT_DIR"
    find Sources Tests -name '*.swift' -print0 \
      | xargs -0 -n 16 -P "$(nproc)" .build/lint-tools/bin/swiftformat --lint --verbose --cache ignore 2>&1 \
      | sed -E -e 's/Running SwiftFormat\.\.\.//' \
        -e 's/\(lint mode - no files will be changed\.\)//g' \
        -e 's/-- no changes//g' \
        -e 's/^Linting [^:]*\.swift$//' \
        -e 's/^-- rules applied: .*$//' \
        -e 's/Source input did not pass lint check\.//' \
        -e 's/Reading config file at [^:]*\/\.swiftformat//' \
        -e 's/SwiftFormat completed in [0-9.]+s\.//' \
        -e 's/[0-9]+\/[0-9]+ files require formatting(, [0-9]+ files? skipped)?\.//' \
        -e '/^[[:space:]]*$/d'
  )
  printf 'Swift formatting OK\n'
}

check_machine_sync_vectors
check_capabilities
check_swift_format
