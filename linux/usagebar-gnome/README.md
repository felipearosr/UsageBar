# UsageBar — GNOME Shell extension

A native GNOME panel frontend for AI coding-provider usage limits, ported from
[CodexBar](https://github.com/steipete/CodexBar): per-provider chips in the top
bar, and an anchored popover with a tab strip (All + per provider) — rate-window
progress bars (including per-model limits like "Fable only"), reset countdowns,
pace, a cost dashboard (KPI grid, daily trend chart, top models), quota
notifications, and a libadwaita Settings window. This is the primary
Linux/GNOME surface; the Tauri app in `../codexbar-tray/` is the fallback for
non-GNOME desktops (KDE, XFCE, …).

Self-contained: it supervises its own `codexbar serve` child on a free
loopback port (restart with backoff, killed on disable) and polls
`GET /usage` / `GET /cost`. It runs `$CODEXBAR_BIN` when that points at an
executable; otherwise the fork's CLI that the .deb/.rpm (see
[`../INSTALL.md`](../INSTALL.md)) ship at `/usr/libexec/usagebar/codexbar`,
then `usagebar` on `PATH` or in `~/.local/bin`,
`/home/linuxbrew/.linuxbrew/bin` or `/usr/local/bin`, then `codexbar` in those
same places. The extension never
downloads or updates the CLI; Settings → General → codexbar CLI shows the path
in use and its version. Machine Sync needs the fork's CLI.

## Install (development)

```bash
ln -sfn "$PWD/usagebar@felipearosr.github.io" \
  ~/.local/share/gnome-shell/extensions/usagebar@felipearosr.github.io
glib-compile-schemas usagebar@felipearosr.github.io/schemas/
gnome-extensions enable usagebar@felipearosr.github.io
```

GNOME only scans for new extensions at login — log out and back in the first
time. Subsequent code edits also need a fresh shell: verify headless/nested
instead of logging out each time — see `../BOOTSTRAP.md` steps 6–7 for the
exact commands (isolated `DCONF_PROFILE`, `gnome-shell --headless` /
`--devkit`) and `../codexbar-tray/NEXT_PHASE.md` for the gotcha list.
Never point `gsettings set org.gnome.shell enabled-extensions` at your real
dconf from a test session — it clobbers your extension list and wedges
dconf-service.

Health check from a running session:
`gnome-extensions info usagebar@felipearosr.github.io` and
`journalctl --user -b -g 'usagebar|codexbar'` (no `JS ERROR` lines, state
ACTIVE, one `codexbar serve` child).

## Tests

Run the dependency-free render-state regression tests and syntax checks with:

```bash
node --test linux/usagebar-gnome/tests/*.test.mjs
node --input-type=module --check < linux/usagebar-gnome/usagebar@felipearosr.github.io/extension.js
node --input-type=module --check < linux/usagebar-gnome/usagebar@felipearosr.github.io/renderstate.js
```

Check generated provider metadata with:

```bash
python3 linux/usagebar-gnome/tools/gen-provider-meta.py --check
```

CI and the upstream merge rehearsal run this check. After syncing upstream,
regenerate with `python3 linux/usagebar-gnome/tools/gen-provider-meta.py`; never
hand-edit `providermeta.js`. Inputs are the Swift descriptors, the guarded Kimi
China console URL chain in `KimiRegion.swift`, and the generator's explicit
`LEGACY_META` entries for Crof, CrossModel and Kimi K2 (unofficial). Those entries
support older CLIs; a current descriptor always overrides a legacy entry.
Unsupported changes to Kimi's expression fail the check until its bounded
resolver is updated.

## extensions.gnome.org ZIP

Build the ZIP uploaded to extensions.gnome.org and lint it against the
mechanically checkable review guidelines:

```bash
python3 linux/usagebar-gnome/tools/ego-zip.py build    # → linux/dist/usagebar@felipearosr.github.io.shell-extension.zip
python3 linux/usagebar-gnome/tools/ego-zip.py lint path/to/extension.zip
python3 -m unittest discover -s linux/usagebar-gnome/tests -p 'test_*.py'
```

The ZIP holds only an allowlist: the modules `extension.js` and `prefs.js`
import, `stylesheet.css`, `metadata.json`, the schema XML, UsageBar's own
`icons/usagebar-machine{,s}-symbolic.svg` and `LICENSE` (no tests, tools,
provider logos or compiled schema; GNOME 44+ compiles schemas on install).
The UI smoke (`uismoke.js`, `fakeserve.js`) stays out too: `extension.js` loads
it between two `ui-smoke-loader` marker comments, and the build cuts that block
or fails when the markers are not exactly one pair. The .deb and .rpm take the
same JavaScript from `ego-zip.py modules --out DIR`.
Lint errors (files outside the allowlist, provider logos, binaries, bad
`metadata.json` keys or `shell-version`, leftovers of the UI smoke, schema ID/path outside
`org.gnome.shell.extensions`, minified JS, deprecated modules, Gtk in the shell
process or St in prefs) fail the build; warnings (import-time work, discarded
source/signal IDs, debug logging, interpreter subprocesses, brand logos) are
for the reviewer. CI runs both, plus a warning-only ESLint report
(`eslint.config.mjs`), on pull requests that touch the extension.

## Machine Sync

Once this Machine is paired (`codexbar sync create` / `codexbar sync pair`),
the refresh loop asks the `codexbar serve` child to push (`POST /sync/push`,
about every 150 s ± 20 s) and a Providers | Machines tab strip appears. The
Machines tab lists every Machine with an active dot, today and 30-day Spend,
its share, the top provider/model split, and Coverage. It reads the Sync
Server (`GET /sync/status?refresh=1`) on the push cadence while the tab is
open, and otherwise only once its data is older than 5 minutes. When a read
fails or serve stops answering, the last good data stays on screen, greyed,
under a banner that says why (`syncErrorText` maps the `reason` serve sends: an
unreachable Sync Server, a Machine that has to be paired again, …). Unpaired
Machines never see the tab strip.

From 7 days before the Sync Group expires, the popover says under its header
when sync ends, and afterwards how long the data stays readable; the paired
Settings page says the same. A notification comes 3 days and 1 day before, once
each, unless notifications are off.

Settings → **Machine Sync** sets it up without a terminal. Unpaired, it offers
two paths: create a Sync Group (type the server URL, or paste an Enrollment
Link to fill in the URL and the Enrollment Token; the page asks the server's
`GET /v1/info` and shows the Enrollment Token field only when the server says
the token is optional or required; no server is named or suggested) or join
one by pasting a Pairing Link. Paired, it shows the Sync Server, shows or
copies the Pairing Link with recovery-key guidance, renames this Machine, sets
the Reporting Day (timezone and start hour), lists the other Machines with
Retire and Forget, runs a push on demand, and leaves the group. Every action
runs a `codexbar sync …` command with `--json-only`; failures carry a `reason`
(`machine_limit`, `enrollment_expired`, …) that `syncprefs.js` turns into
plain language. The Pairing Link reaches `codexbar sync pair -` on stdin, never
in argv. The Enrollment Token reaches `codexbar sync create -` the same way,
inside an Enrollment Link; only a token such a link can't carry, or a CLI too
old to read one, gets `--token`. The page doesn't log.

An Enrollment Link clicked in a browser opens this page with the link filled
in. The .deb and .rpm install
[`io.github.felipearosr.UsageBar.desktop`](../packaging/io.github.felipearosr.UsageBar.desktop)
for the two link schemes. It is D-Bus activated and has no `Exec`, so GIO calls
`org.freedesktop.Application.Open` on the name the extension owns while it is
on (`enrollmentbus.js`), and no UsageBar command line holds the token. The
extension keeps the link in memory, sets `prefs-page` to `sync-link` and opens
the preferences, which take the link once over the same bus. A bad link shows
an error. On a paired Machine the page asks first, then offers **Replace Sync
Group** (`codexbar sync create --replace`), which leaves the old group only
after the server accepted the new one.

The pure state tests cover idle-render coalescing and cancellation, bounded
cost-cache invalidation (including empty results), keyed provider-row reuse and
order changes, and positive/negative icon lookup caching. `tests/cli.test.mjs`
covers the codexbar lookup order and `--version` parsing.

Run the rendered dashboard smoke test on a Linux host with GNOME Shell using:

```bash
make test-linux-ui
```

It starts an isolated headless GNOME session, injects deterministic cost data,
opens the real dashboard, verifies that its range/metric/breakdown controls are
painted on-screen, exercises each control family, checks the four-provider cap,
and fails on extension JavaScript errors. Every run prints paths to its JSON
result, GNOME log, and full-stage PNG screenshot under `/tmp`. Settings and
the CLI's `config.json` live in the run's own directory there, so concurrent
runs don't change each other's settings or yours.

The smoke is `uismoke.js`, which only a source checkout has. `enable()` loads it
when `USAGEBAR_UI_SMOKE_RESULT` is set and starts the extension with the
smoke's host instead of the GNOME one.

## Provider logos

Provider logos live in `usagebar@felipearosr.github.io/icons/` for development
checkouts and the .deb/.rpm packages. The build submitted to
extensions.gnome.org leaves them out (third-party trademarks). Without a logo:

- where the logo stands alone (panel chips, the providers a Machine used), the
  provider's full name is printed in its place, in its brand color lightened
  or darkened to stay readable on the panel or popover (`brandtext.js`); names
  over 18 characters are cut with an ellipsis;
- where the name is already printed beside it (All tab rows, the detail
  header, model rows, the cost dashboard), the logo is left out and the row
  closes up. In the spend and chart legends, where the tinted logo was the
  color key, the name takes the brand color instead.

Set `USAGEBAR_HIDE_PROVIDER_ICONS=1` to see that build's look with the logos
in place, e.g. `USAGEBAR_HIDE_PROVIDER_ICONS=1 ./linux/run-dev.sh`. The UI
smoke test runs once with logos and once with them hidden.

### Downloading the logos

A build without logos offers to download them: a card above the All tab
("Show provider logos?", with Download and Not now) and Settings → General →
Provider logos (Download, Update, Remove). Nothing is fetched until the user
clicks Download, and an extension update never fetches on its own; Settings
shows when the installed logos are from an older release.

- The download is the release's `usagebar-provider-icons-<version>.json` and
  its `.sha256`, from the release the extension came from (metadata.json
  `version-name`). `linux/release/package-logos.sh` builds the pack from
  `icons/ProviderIcon-*.svg`.
- `logopack.js` checks it: the checksum, the format and version, provider
  ids, and plain SVGs only (no scripts, event handlers, foreign content,
  entities or links outside the file). The release build and
  `verify-assets.sh` run the same check.
- `logoinstall.js` writes the logos to `~/.local/share/usagebar/icons/`,
  outside the extension directory that an update replaces, and swaps the new
  directory in only once every file is written. The `logo-pack-version`
  setting tells the extension and an open Settings window to redraw.
- Logos shipped in `icons/` win over downloaded ones.
- "Not now" sets `logo-prompt-dismissed`; Settings still offers the download.

To try the download from a checkout, build a pack, serve it, and name its
version:

```bash
linux/release/package-logos.sh 0.0.0-dev /tmp/logo-pack usagebar-provider-icons-0.0.0-dev.json
python3 -m http.server --bind 127.0.0.1 --directory /tmp/logo-pack 8123 &
USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_LOGO_PACK_BASE_URL=http://127.0.0.1:8123 \
    USAGEBAR_LOGO_PACK_VERSION=0.0.0-dev ./linux/run-dev.sh
```

`USAGEBAR_LOGO_PACK_VERSION` only applies to a checkout (no `version-name`)
with `USAGEBAR_LOGO_PACK_BASE_URL` set. `linux/test-devkit-ui.sh` runs this
download as its last pass, clicking Not now and then Download.


## Files

- `usagebar@felipearosr.github.io/clicompat.js`: decides from the CLI's
  capability report (`/health` for the popover, `--version --json` for
  Settings) which fork-only features it has. `clifeatures.js`, its table of
  names and minimum UsageBar versions, is generated from
  `Sources/CodexBarCLI/CLICapabilities.swift`: after changing that enum, run
  `python3 linux/usagebar-gnome/tools/gen-capabilities.py`. `make lint` and CI
  fail while a copy is stale. Tested in `tests/clicompat.test.mjs` and
  `tests/test_gen_capabilities.py`.
- `usagebar@felipearosr.github.io/payload.js`: pure `/usage` row and window
  helpers, including tertiary pace and which of Antigravity's windows count.
  Tested in `tests/payload.test.mjs`.
- `usagebar@felipearosr.github.io/notify.js`: pure Quota notification planner.
  Its memo survives disable/enable and stale rows, and prunes expired cycles.
  Tested in `tests/notify.test.mjs`.
- `usagebar@felipearosr.github.io/syncexpiry.js`: when a Sync Group ends: the
  notice and the once-only notifications, with a memo kept in GSettings.
  Tested in `tests/syncexpiry.test.mjs`.
- `usagebar@felipearosr.github.io/servesupervisor.js`: serve child supervisor
  with restart backoff, a port per spawn, and SIGTERM followed by SIGKILL.
  Restarts a serve stuck at its memory limit, at most once every 10 minutes
  and never during an account action.
  Pure logic tested in `tests/servesupervisor.test.mjs`.
- `usagebar@felipearosr.github.io/servelimit.js`: runs serve in its own systemd
  scope with a memory limit (1.5 GB, plus 512 MB of swap) and a low CPU priority,
  bound to the shell's service so it stops with it, or without either where
  `systemd-run` doesn't work. Tested in `tests/servelimit.test.mjs`.
- `usagebar@felipearosr.github.io/servememory.js`: tells from the scope's
  memory files when serve is stuck at that limit: almost no file cache left and
  constant refaults for two minutes. Tested in `tests/servememory.test.mjs`.
  `servememoryfs.js` reads the files.
- `usagebar@felipearosr.github.io/serveclient.js`: the only module that
  builds serve URLs: one method per route, request sharing (`inflight.js`)
  and typed errors, over an injected transport. Tested in
  `tests/serveclient.test.mjs`. `httptransport.js` is that transport over
  Soup 3. `serveclient.js` also holds serve's capability report, and for a CLI
  without one the 404 probe on `/sync/status`; without Machine Sync it sends
  no `/sync/*` request.
- `usagebar@felipearosr.github.io/syncmonitor.js`: the Machine Sync state and
  tick: when to ask `/health`, read the status, push, and what a failure
  keeps on screen. Tested in `tests/syncmonitor.test.mjs`.
- `usagebar@felipearosr.github.io/usagemonitor.js`: when to ask serve for
  `/usage`, the Provider Account kinds and lists and the cost reports, and
  whether an answer still counts: the poll timer, the first `/usage` waiting
  for `/health`, one fetch at a time, stale rows, removed accounts and the
  refresh after an account change. It polls cost after each `/usage` and when
  the popover opens: one `/cost` request per provider that is due, every
  2 minutes, or after timeouts in a row 4, 8, then 10 minutes later, one such
  provider at a time. A failed refresh keeps the last report that had days.
  OpenCode Go's cost is read on this computer, by a reader `extension.js`
  gives it. Tested in `tests/usagemonitor.test.mjs`.
- `usagebar@felipearosr.github.io/spendview.js`: `SpendView`, Spend in the
  picked Machine scope. It holds this Machine's cost reports (`setReports`),
  Machine Sync's payload and error (`setSync`) and the picked Machine scope
  (`pick`), and answers for the spend row, the provider cards and the cost
  dashboard: `scope`, `label`, `overview(days)`, `localOverview(days)`,
  `provider(id)` and `notice(days)`. An answer stays the same object until its
  content changes, so callers compare answers to know whether to redraw. Asking
  never changes the scope: a picked Machine that leaves the Sync Group puts it
  back to All Machines in `setSync` or `pick`. The scoping rules, and what the
  Machine pickers list, are in `machinesync.js`. Also the overview, KPI and
  trend chart arithmetic for a given day, what a trend chart and its legend
  draw (`trendView`), and the token and dollar formatting the popover uses.
  Tested in `tests/spendview.test.mjs`.
- `usagebar@felipearosr.github.io/fakeserve.js`: canned serve answers for the
  Node tests and the UI smoke, which connects it with `_connectServe`. Does
  not ship.
- `usagebar@felipearosr.github.io/uismoke.js`: the UI smoke's steps and its
  host. It gets the extension and a few helpers from `extension.js`. Does not
  ship.
- `usagebar@felipearosr.github.io/clirunner.js`: the only way the extension
  and Settings run a single CLI command, apart from those opened in a
  terminal: takes a verb (arguments, timeout,
  parser), never rejects, one result shape. The verbs are in `cli.js` and, for
  `codexbar sync`, `syncprefs.js`. Tested in `tests/clirunner.test.mjs`.
  `cliprocess.js` is its `Gio.Subprocess` side and finds the CLI.
- `usagebar@felipearosr.github.io/cliconfig.js`: where the CLI's
  `config.json` is (the CLI's own order: `CODEXBAR_CONFIG`, `XDG_CONFIG_HOME`,
  `~/.config/codexbar`, `~/.codexbar`) and how one provider in it changes:
  read, change, check nobody else wrote, replace. Tested in
  `tests/cliconfig.test.mjs`. `cliconfigfs.js` reads, writes and watches the
  file; nothing else in the extension or Settings opens it.
- `usagebar@felipearosr.github.io/gnomehost.js`: the host the extension
  gets when it starts: reads Claude Code's account config, the statusLine
  feed's status and the CLI's config, finds terminals and installers, shows
  notifications, opens links and creates the CLI runner. The UI smoke brings a
  host of its own instead, so add new outside access to both. No Node test:
  it only wraps GNOME APIs.
- `usagebar@felipearosr.github.io/statusfeeds.js`: provider status pages,
  their parsing, the state and incident count a card shows, and a fetcher with
  its own connections. Tested in `tests/statusfeeds.test.mjs`.
- `usagebar@felipearosr.github.io/extension.js` — everything else: starts
  serve (Gio.Subprocess), reads OpenCode Go's cost, panel indicator + popover
  UI (St widgets), quota notifications.
- `usagebar@felipearosr.github.io/logopack.js` — the provider logo pack:
  where it is downloaded from, its checks, and what the popover card and
  Settings row offer (pure; tested in `tests/logopack.test.mjs`).
  `logoinstall.js` downloads, installs and removes it.
- `usagebar@felipearosr.github.io/brandtext.js` — brand-colored provider
  names for builds without logos: contrast-safe tints of each provider's
  color (pure; tested in `tests/brandtext.test.mjs`).
- `usagebar@felipearosr.github.io/panelposition.js` — the Position in top
  bar choices: each one's panel box, slot and Settings label (pure; tested
  in `tests/panelposition.test.mjs`).
- `usagebar@felipearosr.github.io/planlabel.js` — the plan tag beside each
  provider name: raw plan codes through the generated `planLabels` tables,
  and Claude's own label from Claude Code's account config
  (`oauthAccount.planDisplayName`) for the matching account (pure; tested in
  `tests/planlabel.test.mjs`).
- `usagebar@felipearosr.github.io/providerview.js` — what each provider's row
  on the All tab and its open detail show, and which of their parts are rebuilt
  instead of updated in place. `providerCardView` is the whole detail, as
  sections in the order they are drawn: the head and its account buttons, the
  status and error banners, Quota windows, a block per Provider Account,
  credits and Spend with its chart. Each section has a `structure` (which
  widgets) and a `text`. A new part of the card is added there, as a section or
  a field of one, and then drawn in `extension.js`: a new section needs a slot
  in `_newDetailCard`, which sets where it goes, and its widgets in
  `_buildWidgets`. Percents, countdowns and wording go in `text`, so an open
  card keeps its widgets; only the chart is all `structure`, as new data
  redraws it (pure; tested in `tests/providerview.test.mjs`).
- `usagebar@felipearosr.github.io/quotatext.js` — the wording of a quota
  window: its short label, color step and reset countdown, in English or
  Spanish (pure; tested in `tests/quotatext.test.mjs`).
- `usagebar@felipearosr.github.io/authlogin.js` — which provider errors are
  auth failures, each provider's login command, and the terminal launcher
  order for the error banner's "Log in" button (pure; tested in
  `tests/authlogin.test.mjs`).
- `usagebar@felipearosr.github.io/machinesync.js` — Machine Sync push/read
  cadence and the Machines tab view model (pure; tested in
  `tests/machinesync.test.mjs`).
- `usagebar@felipearosr.github.io/prefs.js` — libadwaita preferences
  (thresholds, notifications, per-provider chip visibility).
- `usagebar@felipearosr.github.io/syncpage.js` — the Machine Sync preferences
  page; `syncprefs.js` holds its CLI invocations and error texts (pure; tested
  in `tests/syncprefs.test.mjs`).
- `usagebar@felipearosr.github.io/enrollmentlinks.js` — Enrollment Links
  opened from a browser, kept in memory until the preferences take them (pure;
  tested in `tests/enrollmentlinks.test.mjs`); `enrollmentbus.js` is its D-Bus
  side.
- `usagebar@felipearosr.github.io/schemas/` — GSettings schema
  (`org.gnome.shell.extensions.usagebar`); re-run `glib-compile-schemas`
  after editing.
- `usagebar@felipearosr.github.io/stylesheet.css` — chips, tabs, cards,
  bars, chart, tooltip.
- Payload shapes: see `../codexbar-tray/fixtures/` (real `/usage` and `/cost`
  captures) and `Sources/CodexBarCLI/CLIPayloads.swift` / `CLICostCommand.swift`.
  Gotchas: dollar amounts arrive under `totalCost` (daily/totals) but `cost`
  (model breakdowns); per-model bars only exist with claude source `oauth`.
