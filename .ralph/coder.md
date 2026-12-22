<!-- ralph:section CONVENTIONS -->
## Conventions

- Keep upstream files untouched where you can: put Linux work in `linux/`, and
  Swift in a new fork-owned file such as `Foo+UsageBar.swift`. An upstream file
  gets at most a one-line hook, listed in `linux/upstream/hook-allowlist.tsv`.
- Changelog entries go in `linux/CHANGELOG.md`, never the root `CHANGELOG.md`.
- Never run `linux/run-dev.sh`, and never touch a running `gnome-shell`.

<!-- ralph:section GATES -->
Run what matches your change and fix what it surfaces: `node --test <file>` for
the GNOME extension, `python3 -m unittest <file>` for its tools, and the
container `swift test --filter <Suite>` command from your brief for Swift.
