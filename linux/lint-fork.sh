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
# Small batches, because SwiftFormat queues all its files at once and fails a file whose rule takes over about a
# second of wall clock ("rule timed out"), which happens on a busy machine. The batches would race on the cache file.
check_swift_format() {
  [[ "$(uname -s)" == Linux ]] || return 0
  "${ROOT_DIR}/Scripts/install_lint_tools.sh" swiftformat
  (
    cd "$ROOT_DIR"
    find Sources Tests -name '*.swift' -print0 \
      | xargs -0 -n 16 -P "$(nproc)" .build/lint-tools/bin/swiftformat --lint --cache ignore 2>&1 \
      | { grep -vE '^(Running SwiftFormat|\(lint mode|Reading config file|SwiftFormat completed|[0-9]+/[0-9]+ files)' || true; }
  )
  printf 'Swift formatting OK\n'
}

check_machine_sync_vectors
check_capabilities
check_swift_format
