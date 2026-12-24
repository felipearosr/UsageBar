#!/usr/bin/env bash
# Parser for the fork delta allowlist (fork-owned; see linux/upstream/FORK-DELTA.md).
# The only reader of its format: fork-delta.sh and merge-rehearsal.sh both call it.
#
#   parse-allowlist.sh <file> [<display name>]
#
# Entries are tab-separated: <upstream path> <TAB> <fork feature> <TAB> <budget> [<TAB> note].
# The budget is the most lines the fork may add to that file. Blank lines and lines
# starting with '#' are ignored.
#
# Prints "<line>\t<path>\t<feature>\t<budget>" per entry. Exits 2 if any entry is malformed,
# after naming each one on stderr as <display name>:<line>.

set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  printf 'usage: parse-allowlist.sh <file> [<display name>]\n' >&2
  exit 2
fi
[[ -r "$1" ]] || { printf 'parse-allowlist: cannot read %s\n' "$1" >&2; exit 2; }

awk -F'\t' -v file="${2:-$1}" '
  /^[[:space:]]*(#|$)/ { next }
  {
    if ($1 == "" || $2 ~ /^[[:space:]]*$/ || $3 !~ /^[0-9]+$/) {
      printf "parse-allowlist: %s:%d: want <path><TAB><fork feature><TAB><budget>[<TAB>note], got: %s\n", \
        file, FNR, $0 > "/dev/stderr"
      bad = 2; next
    }
    if ($1 ~ /^linux\//) {
      printf "parse-allowlist: %s:%d: %s is under linux/, which never needs an entry\n", \
        file, FNR, $1 > "/dev/stderr"
      bad = 2; next
    }
    if ($1 in seen) {
      printf "parse-allowlist: %s:%d: %s is already listed on line %d\n", file, FNR, $1, seen[$1] > "/dev/stderr"
      bad = 2; next
    }
    seen[$1] = FNR
    printf "%d\t%s\t%s\t%s\n", FNR, $1, $2, $3
  }
  END { exit bad }
' < "$1"
