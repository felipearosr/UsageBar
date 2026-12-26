---
summary: "CodexBar CLI for fetching usage from the command line."
read_when:
  - "You want to call CodexBar data from scripts or a terminal."
  - "Adding or modifying Commander-based CLI commands."
  - "Aligning menubar and CLI output/behavior."
---

# CodexBar CLI

A lightweight Commander-based CLI that mirrors the menu bar app’s provider fetchers and config file.
Use it when you need usage numbers in scripts, CI, or dashboards without UI.

## Install
- In the app: **Preferences → Advanced → Install CLI**. This symlinks `CodexBarCLI` to `/usr/local/bin/codexbar` and `/opt/homebrew/bin/codexbar`.
- From the repo, after installing `CodexBar.app` in `/Applications`: `./bin/install-codexbar-cli.sh` (same symlink targets; requires macOS administrator approval).
- Manual: `ln -sf "/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI" /usr/local/bin/codexbar`.

The bundled macOS CLI identifies its running executable and containing app through the operating system, even
when launched through these symlinks. Mutable external aliases are not added to new credential-cache trust lists.
Existing signature validation, disabled-access settings, and no-prompt rules still apply; standalone development
binaries do not gain access to the app's persistent cache.

The repo installer requires an executable `/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI`; a missing
helper is an error. It starts the system POSIX shell with `-p` to ignore inherited functions and startup hooks
before helper validation or failure handling. This shell mode does not elevate privileges; macOS administrator
approval is still required. The installer uses absolute system tools, clears the inherited environment before
requesting approval, and stops on installation failure. The in-app installer is separate and uses Foundation symlinks.

### Release tarball install (macOS/Linux)
- Homebrew formula (Linux today): `brew install steipete/tap/codexbar`.
- Download release tarballs from GitHub Releases:
  - macOS: `CodexBarCLI-v<tag>-macos-arm64.tar.gz`, `CodexBarCLI-v<tag>-macos-x86_64.tar.gz`
  - Linux (glibc): `CodexBarCLI-v<tag>-linux-aarch64.tar.gz`, `CodexBarCLI-v<tag>-linux-x86_64.tar.gz`
  - Linux (static musl): `CodexBarCLI-v<tag>-linux-musl-aarch64.tar.gz`, `CodexBarCLI-v<tag>-linux-musl-x86_64.tar.gz`
- Extract and run `./codexbar` (symlink) or `./CodexBarCLI`.

```
tar -xzf CodexBarCLI-v0.17.0-macos-x86_64.tar.gz
./codexbar --version
./codexbar usage --format json --pretty
```

## Build
- `./Scripts/package_app.sh` (or `./Scripts/compile_and_run.sh`) bundles `CodexBarCLI` into `CodexBar.app/Contents/Helpers/CodexBarCLI`.
- Standalone: `swift build -c release --product CodexBarCLI` (binary at `./.build/release/CodexBarCLI`).
- Dependencies: Swift 6.2+, Commander package (`https://github.com/steipete/Commander`).

## Configuration
CodexBar reads the resolved config file for provider settings, secrets, and ordering. New installs use
`~/.config/codexbar/config.json`; absolute `XDG_CONFIG_HOME` paths and `CODEXBAR_CONFIG` are supported, and existing
`~/.codexbar/config.json` installs keep using the legacy file when no XDG config exists.
See [Configuration](configuration.md) for the schema and [Providers](providers.md) for every registered provider's
sources and setup guide. The [provider ID list](provider-ids.md) is generated from the registry;
`codexbar config providers` lists providers and their configured enablement without fetching usage.

## Command
- `codexbar` defaults to the `usage` command.
  - `--format text|json|toon` (default: text).
  - Text output and full terminal cards include history already supplied by the selected provider, such as OpenRouter Activity spend or Grok local token totals. They preserve the source period, currency, known zero values, and reported/estimated cost labels. This live history remains separate from the ordinary usage JSON schema and the `cost` command.
  - Usage JSON includes optional `resetCredits` with `available` and `nextExpiresAt`, derived from the shared unexpired, available reset-credit inventory. This compact summary contains no credit identifiers; an absent inventory omits the summary.
  - Usage JSON includes optional `rateWindowLabels` for present windows from built-in providers. Consumers can use these display labels when a window omits its cadence; missing windows and unknown provider IDs do not gain invented labels.
  - JSON uses the generic `usage.details` array for provider-specific information. Each section contains an optional
    `title`, `rows` (`label`, `value`, and optional `secondaryValue`), and an optional `bars` or `line` chart. The same
    shape is returned by `GET /usage` from `codexbar serve`.
  - Legacy provider-specific keys such as `openRouterUsage`, `clawRouterUsage`, and `sub2APIUsage` are not compatibility
    aliases; clients must read `usage.details`. Unknown legacy keys in cached or iCloud-synced snapshots are ignored
    when decoding.
  - `--format toon` emits the same payload as `--format json` (and implies `--json`'s credits/no-color behavior),
    rendered as [TOON](https://github.com/toon-format/spec) instead: uniform arrays of scalar-only objects (for
    example `usage.details[].rows`) collapse into a compact `rows[N]{label,value}:` table, everything else falls
    back to an indented list form. This is a presentation-only mapping of the existing JSON schema — no new fields,
    no denormalization — intended for agents that want a token-cheaper alternative to parsing JSON. `usage --format
    toon` is the only command that supports it; every other command still advertises and accepts only
    `--format text|json`, and treats `toon` like any other unrecognized value.
- `codexbar cost` prints token cost usage for Claude, Codex, Cursor, Antigravity, Muse Code, and Pi.
  - Claude and Codex are scanned from local session logs without web/CLI access.
  - [Pi](pi.md) reads supported Pi/OMP local assistant history. Selecting Pi alongside Claude/Codex keeps those providers native-only so combined totals count each source once.
  - Muse Code reads bounded local session logs and reports recorded token history without credentials, provider requests, or invented dollar costs. Partial and unavailable history remain distinct from measured zero (see [Muse Code](muse.md)).
  - Antigravity reads supported local token history without provider CLI or credential access. Known models receive API-price estimates from the pricing catalog, which may be refreshed from public models.dev data over the network; unknown models remain unpriced. These estimates are not Antigravity charges or credit deductions. Unsupported timestamps leave history unavailable. An incomplete scan still reports the rows it decoded, with every total marked a lower bound (see `docs/antigravity.md`). The same provider selection applies to `serve /cost` and dashboard cost collection.
    Text output labels priced results as local estimates and token-only results as token history, and distinguishes unavailable or lower-bound history from a complete period with no recorded usage.
  - Cursor is fetched from the cookie-authenticated cursor.com dashboard API (macOS only; see `docs/cursor.md`) and honors the configured cookie source: a non-empty Manual header is required and forwarded, while Off fails explicitly instead of silently omitting Cursor.
  - `--format text|json` (default: text). `--json` includes the same cost concepts as Settings → Usage & Spend (token mix, `provenance`, coverage), but it is not the dashboard Export JSON schema. CLI places mix fields under each provider's `totals` and emits `provenance`/`coverage` on that provider object; Export JSON nests `tokenMix`, `provenance`, and `coverage` under `groups[]`.
  - OpenCodex appears as a separate `opencodex` payload only when **Include OpenCodex usage logs** is on in Settings. That payload does not invent `projects` (OpenCodex logs have no workspace path).
    It refreshes cached models.dev prices before estimating recorded provider/model usage. OpenRouter model namespaces
    remain scoped to OpenRouter, and missing usage or price fields remain unknown rather than zero. See [model pricing](model-pricing.md).
  - `--refresh` ignores cached scans.
  - `--breakdown` adds Claude-only daily and top-model details to text output. Both sections use the same last seven calendar days (or the shorter requested interval); when that interval has no rows, both explicitly label the latest recorded days. Incomplete attribution is marked partial. Ordinary text, other providers, and JSON output are unchanged.
  - `--provider-native-only` is experimental and excludes pi and OMP session mirrors from Claude and Codex history.
  - `--provider codex --remote <ssh-host>` produces one manual report with separate local and remote summaries. Histories are never added together, since sessions can overlap across machines. SSH uses the host's existing trusted configuration and noninteractive authentication, without agent or port forwarding. It requires an already trusted host key and a remote CLI supporting `--summary-only`.
    Each successful text report shows `Snapshot updated:` using that source summary's `updatedAt` as an absolute ISO 8601 timestamp in UTC (`Z`). This is the source snapshot time, not the last usage event, command execution time, or SSH receipt time. Day boundaries retain each host's own timezone.
  - `--provider codex --format json --summary-only` emits a one-element, versioned summary array with no account identity, project paths, model rows, or session content. Schema version 1 retains `updatedAt`, `bucketTimeZone`, `historyDays`, `currencyCode`, `historyCoverageIsEstablished`, and separate `today`/`history` totals with optional `totalTokens`/`costUSD`, incomplete-request counts, coverage categories, and provenance. Missing totals remain unavailable.
  - Host reports always scan native Codex history only. `--days` and `--refresh` apply on both hosts; each host retains its own calendar and pricing. Both modes reject `--group-by` and `--breakdown`; `--remote` and `--summary-only` cannot be combined. Ordinary `cost` output remains compatible.
  - Remote capture is bounded to 16 KiB per stream during execution, with a 60-second client process timeout. Unsupported versions, invalid totals, overflow, and unexpected output fail closed. Remote failure retains a successful local row and exits nonzero; JSON remains one document. Ctrl-C and termination signals cancel collection and await local SSH subprocess cleanup. The remote scanner follows its SSH server's disconnect behavior and may finish after the client exits.
- `codexbar cards` prints a one-shot usage snapshot as a responsive terminal card grid.
  - Reuses the same provider, source, account, credits, and status flags as `codexbar usage`.
  - Account lines and plan badges are included in the card grid by default.
  - `--brief` renders a compact table (Provider / Usage / Reset) instead of the card grid.
  - Antigravity quota-summary text and full cards show each visible quota bucket, including weekly limits. Unknown usage is shown as unavailable without a percentage or bar; brief cards retain an unavailable first quota and its reset context. Idle-family filtering is display-only, and raw usage JSON retains every window. Legacy model-quota responses keep their family labels.
  - Stdout is always rendered text; `--json-output` only affects stderr logs (no JSON card payload).
  - Failed providers are summarized in a footer (not rendered as error cards).
  - When the opt-in Claude claude-swap integration returns two or more accounts—or one account with
    `claudeSwapShowSingleAccount` enabled—cards renders every account in active-first/slot order instead of the
    ambient or token-account Claude cards. This applies on macOS and Linux, including an explicit
    `--provider claude`; `--source auto` remains eligible.
  - `--account`, `--account-index`, `--all-accounts`, and explicit non-auto source flags preserve their requested
    ambient behavior and do not invoke claude-swap. Zero-account lists always retain ambient Claude output;
    one-account lists do so unless `claudeSwapShowSingleAccount` is enabled.
  - claude-swap sentinel accounts remain successful cards with their problem text and no fabricated usage metrics.
    A list adapter, parser, or timeout failure retains useful ambient Claude output, adds a distinct
    `Claude (claude-swap)` failure footer entry, and makes the command exit non-zero.
  - This precedence is cards-only: `codexbar usage` and `codexbar serve` keep their existing output cardinality.
  - Honors `$COLUMNS` for layout; falls back to 80 columns. Use `--no-color` for plain output.
  - Kitty, Ghostty, WezTerm, and other truecolor terminals auto-enable enhanced gradients/outlines.
  - Force enhanced mode elsewhere with `CODEXBAR_CARDS_ENHANCED=1`.
  - Exit code is non-zero when any provider fetch fails.
- `codexbar dashboard` prints one dashboard-v1 JSON snapshot and exits.
  - Honors enabled providers in stable order, carries configured display sort keys, and defaults to full account identity; `--identity redacted` hides email local parts.
  - Provider failures remain row-level errors alongside healthy rows; a valid partial snapshot exits `0`.
  - Stdout contains only the snapshot document. Diagnostics and optional `--json-output` logs go to stderr.
  - `--pretty` formats the document. `--timeout <seconds>` accepts `0...86400`, defaults to `30`, and uses `0` to disable the command deadline.
  - `--output <path>` atomically writes the snapshot to a file (`0644`) instead of stdout — staged in the destination directory, fsync'd, then renamed over the target so readers never observe a partial document. The parent directory must already exist (it is not created), and stdout stays silent on success.
  - Starts no HTTP server and requires no dashboard bearer token. See `docs/dashboard-api.md` for the shared payload contract.
- `codexbar serve` starts a foreground HTTP server for usage and cost JSON, a token-gated dashboard snapshot, and a built-in web UI at `/`.
  - Web usage bars follow the app's **Usage bars fill** setting, read per request on macOS. Dashboard snapshots from
    both `serve` and `codexbar dashboard` expose it as `host.usageBarsShowUsed`. An absent setting defaults to remaining
    percentages, including on Linux; earlier web dashboards always showed used percentages. Quota values are unchanged.
  - Dashboard snapshot identity follows the app's "Hide personal information" setting when `--identity` is absent: the toggle on redacts email local parts, off keeps full emails. The setting is read per request, so a change applies without a serve restart. Pass `--identity redacted` or `--identity full` to pin the mode and ignore the app setting, especially when responses cross a network.
  - `--host <host>` accepts `localhost` or an IPv4 address and defaults to `127.0.0.1`; `localhost` is normalized to `127.0.0.1`. Binding a non-loopback host requires a dashboard token **and** `--allow-plain-http` (see `docs/dashboard-api.md` for the threat model).
  - `--port <port>` defaults to `8080`.
  - `--refresh-interval <seconds>` defaults to `60` and controls the in-memory response cache TTL.
  - `--request-timeout <seconds>` defaults to `30` and bounds each request before returning `504 Gateway Timeout`; use `0` to keep waiting indefinitely. Slow builds continue past the deadline, commit their finished result to the cache, and feed any same-config request already waiting so a 504 self-heals on retry.
  - `--dashboard-token <token>` sets the static bearer token for `GET /dashboard/v1/snapshot`. Prefer the `CODEXBAR_DASHBOARD_TOKEN` environment variable (it wins over the flag; a flag value leaks via `ps`). Empty or whitespace-only tokens are startup errors. Without a token the snapshot route fails closed with `401`.
  - On a **non-loopback** host the token gates **all data routes** — `/usage`, `/cost`, and `/dashboard/v1/snapshot` all require `Authorization: Bearer YOUR_TOKEN`, so account data is never exposed to the network unauthenticated. The static web UI at `/` and `/health` are always open. On the default loopback bind, `/usage` and `/cost` stay unauthenticated.
  - `--allow-plain-http` is the explicit acknowledgment that the bearer token crosses the network **in cleartext on every request** when serving on a non-loopback host. `serve` refuses to start on a non-loopback host without it.
  - Provider config is reloaded for each usage/cost request; cache entries are keyed by the loaded config so provider toggles and source changes do not require restarting `serve`.
  - Transient refresh failures fall back to the last good response for up to ten refresh intervals (minimum five minutes) so polling clients do not flicker between data and errors; disabled when `--refresh-interval 0`.
  - After a cached response expires, `serve` returns the last-good response immediately while rebuilding it in the background; `--refresh-interval 0` keeps every request blocking.
  - The default loopback bind rejects non-loopback `Host` headers; a configured non-loopback `--host` additionally accepts its own name. No CORS, TLS, or daemon mode.
  - Endpoints: `GET /` (web UI), `GET /health`, `GET /usage`, `GET /usage?provider=<id|both|all>`, `GET /cost`, `GET /cost?provider=<id|both|all>`, `GET /cost?provider=<id>&days=<1-365>` (a rolling window that overrides the app's Cost reporting period; in every `/cost` answer, a last good row carries the `message` of the last failed refresh in `refreshError`, until one succeeds), `GET /dashboard/v1/snapshot` (plus `provider=<id>` and `detail=<full|shell>`), `GET /sync/status`, `POST /sync/push`, `GET /accounts/kinds`, `GET /accounts?provider=<id>`, `POST /accounts/add`, `POST /accounts/rename`, `POST /accounts/remove`, `POST /accounts/claude-swap/detect`, `POST /accounts/switch`.
  - `GET /dashboard/v1/snapshot` requires `Authorization: Bearer YOUR_TOKEN`; responses (and all `401`s) carry `Cache-Control: no-store`. The token is never accepted via query string. See `docs/dashboard-api.md` for the payload contract.
  - `GET /health` returns `{"status":"ok"}` plus a `version` field with the running build (e.g. `"0.37.2"`) when resolvable; clients can compare it against `codexbar --version` to detect a `serve` process still running an older binary after an update. UsageBar adds `capabilities` (any of `machineSync`, `providerAccountRows`, `providerAccountKinds`, `providerAccountList`, `providerAccountAddKey`, `providerAccountAddCliLogin`, `providerAccountRename`, `providerAccountRemove`, `providerAccountAddClaudeSwap`, `providerAccountSwitch`; the account actions only when serve has an action token) and, for a UsageBar release build whose version reads `<upstream base>+usagebar.<UsageBar version>`, `usagebarVersion` and `upstreamBase`. `codexbar --version --json` prints the same fields (without `status`) and exits without reading config or credentials or touching the network.
  - Machine Sync: `GET /sync/status` returns `{"paired": false, "reason": "not_paired"}` when this Machine isn't in a Sync Group. Otherwise it returns `paired`, `status` (the Machines and totals of `codexbar sync status --json`, from the local cache; absent until the first read), and `refreshedAt` (last successful read of the Sync Server). When this request's read failed, `status` is the last good data and `error` and `reason` say why; `reason` takes the same values as in the `sync` commands and is absent for errors without one. It reads only local files unless `?refresh=1` asks it to pull new blobs first. `POST /sync/push` runs one push cycle and answers like `codexbar sync push --json`, or `409` when not paired and `502` when the push failed, both with `error` and, when there is one, `reason`. Concurrent refreshes, and concurrent pushes, share one run. UsageBar's own routes follow `--request-timeout` too, except `POST /accounts/switch`, which always waits for claude-swap's answer; a push or Provider Account change past the deadline still finishes, and `?refresh=1` past it answers with the last good data, `error` and `reason` when there is any.
  - Codex usage responses include every visible Codex account, matching the menu bar switcher.
  - Provider Accounts (UsageBar): `GET /usage?accounts=all` (with or without `provider=`) returns one row per Provider Account for a provider with two or more token accounts, fetched one after another. Each account's fetch gets an equal share of what is left of the provider's time budget when it starts (after any delays between fetches), so an account that hangs times out on its own row only and the others still return fresh rows. Each of those rows keeps the usual fields (`account` is the label, `error` is that account's own failure) and adds `accountId` (`<source>:<opaque id>`, e.g. `token:<uuid>`), `accountSource`, `accountLabel` (an account without a label reads `Account N` by store position and also carries `accountLabelIsDefault: true`, so clients can label it themselves), `active` (the store's selected account) and `updatedAt` (when the Quota shown was fetched; absent on an error row). Tagging is all or nothing per provider: a timeout of the whole provider comes back as one error row per account, which the last-good fallback then restores account by account. Every other provider's row, including one with a single account, is the row plain `GET /usage` returns, and plain `GET /usage` keeps its untagged rows. `/health` lists `providerAccountRows` when the route is available. Codex (#168): once it has a managed Codex account that isn't the everyday login, Codex answers with one row per account in Codex's own account list: `accountSource` `codex-system` for the everyday login (`~/.codex` or `CODEX_HOME`, the one marked `active`), `codex-managed` for each managed account (id: its managed-account UUID) and `codex-profile` for a configured profile home. A managed account that is the everyday login is one row. Each account is fetched in its own Codex home, and every account other than the everyday login reads that home through OAuth (or the Codex CLI when that is the configured source and no managed workspace is selected), never through the PAT in `~/.codex`. A profile home with a PAT of its own keeps the configured source, since that PAT is its own. An account with no email reads `Account N` and carries `accountLabelIsDefault: true`. Without a managed account, Codex's rows are the ones plain `GET /usage` returns. With only the everyday login and profile homes, Codex runs exactly as plain `GET /usage` does. Plain `GET /usage` (#183) fetches Codex accounts as upstream does, except when `~/.codex` holds a PAT (or its `auth.json` can't be read) and the source is `auto` or `api`: then every account other than the everyday login reads its own home through OAuth there too, unless it is a profile home with its own PAT, so no other account's row shows the everyday login's PAT usage. With `?accounts=all`, untagged Codex rows with a managed account still fetch it in its own home through OAuth, so a lone managed account next to an everyday login that is only a PAT or API key never shows that PAT's usage. Such an everyday login has no email, so Codex's account list leaves it out: it gets no row of its own, and with two or more managed accounts no row is marked `active`.
  - claude-swap (UsageBar): with `claudeSwapEnabled` and a `claudeSwapExecutablePath` that resolves to an absolute executable (a bare name is looked up on the absolute `PATH` entries), Claude's rows come from one `cswap --list --json` read (no other arguments, no shell; raw output is never returned or logged) instead of the ambient Claude fetch. The slots replace Claude's token accounts too.
    - `/usage?accounts=all` returns one row per slot: `accountId` `claude-swap:<slot>`, `accountSource` `claude-swap`, claude-swap's `active`, `updatedAt` from `usageFetchedAt`, `accountLabelIsDefault: true` when the label is a made-up fallback (`Account N`, `email · Account N`), `disabled: true` for a slot claude-swap holds out of rotation (the label stays the name), and `usage.identity.accountOrganization`. Labels, organizations and messages are stripped of control and escape sequences and bounded.
    - Plain `/usage` returns the active slot's row, or upstream's ambient row when no slot is active. The dashboard snapshot keeps upstream's Claude row.
    - The slot whose email and organization match Claude Code's `oauthAccount` (read from `.claude.json`, never the Keychain) gets the plan from its `organizationType` as `loginMethod` (`claude_max` → `Claude Max`); with the statusLine feed on, a newer capture replaces its windows (see `docs/claude-statusline-feed.md`).
    - A failed read (unknown `schemaVersion`, malformed list, timeout) returns the last good rows, up to serve's stale TTL old, with `stale: true` and the adapter error; their source becomes `claude-swap-stale` unless it was a statusLine one. The error text is the reader's or parser's message, which for a handled claude-swap failure includes its error envelope's `type` and `message`. With no last good rows, the ambient Claude row answers and carries the adapter error in `diagnostic`.
    - With claude-swap off or its executable missing, Claude's rows are unchanged and serve forgets its claude-swap rows.
    - Switching (UsageBar, #171): a row serve can switch to carries `canSwitch: true`: an inactive slot whose credential claude-swap can activate (`ok`, `api_key`, `unavailable` or `foreign_credential`, including a `disabled` slot, which claude-swap keeps out of its own rotation only). Expired, missing, Keychain-inaccessible and unknown credentials, the active slot, a list with `supportsAccountSwitching: false`, and stale rows after a failed read never carry it. `POST /accounts/switch` with `{"provider": "claude", "accountId": "claude-swap:<slot>"}` queues one switch; switches run one at a time and are never cancelled once started, even when the client goes away. Inside the switch serve reads the config (claude-swap still on, which executable) and the list again, refuses a slot that isn't in it or can't be switched to (`404`/`409`, before any command runs), then runs exactly `cswap --switch-to <slot> --json` (no shell, the slot as that read issued it). The result must be schema v1 and name the requested slot; anything else, or claude-swap's error envelope, is `502` `Account switch failed: …`. As soon as the command exits, whatever it answered, serve moves its switch generation on (part of `/usage?accounts=all`'s cache and merge keys whenever the selection includes Claude, so nothing fetched before the switch answers a later request), drops its cached Claude responses and per-account last-good rows (`/usage`, `/usage?accounts=all`, the dashboard snapshot), and answers `provider`, `accountId` and claude-swap's `switched`. Still inside the switch it then reads the list again, unless claude-swap's configuration changed meanwhile, and drops the cached Claude responses once more; that read alone says which slot is active, and when it fails the last good rows stay, marked stale. Like the other account actions it needs the action token, refuses an `Origin`, and is listed on `/health` as `providerAccountSwitch` only when serve has the token. Re-authenticate (#187): the active slot carries `canReauthenticate: true` when its live credential belongs to another account (`foreign_credential`), except in a list with `supportsAccountSwitching: false` or after a failed read. The same `POST /accounts/switch` with `"reauthenticate": true` added to its body then runs the same `cswap --switch-to <slot> --json`, without `--force`, so claude-swap repairs the slot's login. That flag accepts only such a slot, and a request without it still accepts only `canSwitch` ones (`409` otherwise), so an out-of-date row can't switch accounts by accident. The queue, cache and refresh rules are the switch's.
  - Provider Account actions (UsageBar): `GET /accounts/kinds` returns, for every provider with token accounts and for Codex, `{"providers": {"<id>": {"kind", "placeholder", "rename", "remove", "replacesCurrent"}}}`. `kind` is what **Add account…** adds (`key`, `cli-login` or `claude-swap`: `key` for token-account providers other than Codex, Claude and Antigravity, `cli-login` for Codex, and `claude-swap` for Claude) and is absent when the provider can't add one here; `cli-login` has no serve route: the client runs `codexbar codex-accounts add` in a terminal, and `/health` lists `providerAccountAddCliLogin` next to the other account actions; `rename`/`remove` say whether its account rows can be changed through serve (Antigravity's can't be removed, and Codex's managed rows can't be renamed or removed); `replacesCurrent` is true for a provider's first add whenever there's no config key to keep, since the new account then takes over from whatever credential UsageBar uses now (a cookie, an environment key, or the provider's own CLI login). Other providers without token accounts are left out. `GET /accounts?provider=<id>` returns an array with one `{"accountId", "accountLabel", "accountLabelIsDefault", "active"}` per token account the provider's `/usage` row uses, including an only account, whose row carries no account fields. It is `[]` when there are none, the source mode ignores them, for Codex, and for Claude while claude-swap is on; a missing or unknown `provider` is `400`, an unreadable config `500`, and like `/accounts/kinds` it needs no action token. `POST /accounts/add` with a JSON body `{"provider", "label", "token"}` stores a labelled key or cookie in the token-account store and makes it the active account; a blank label becomes `Account N`. On a provider's first add, an API key in its config `apiKey` moves into the first account (`Account 1`) and out of `apiKey`, but only when the provider projects that key into the same environment variable its token accounts set. `POST /accounts/rename` (`{"provider", "accountId", "label"}`) and `POST /accounts/remove` (`{"provider", "accountId"}`) change or delete the one account a `/usage?accounts=all` row or `GET /accounts` entry names (`token:<uuid>`), keeping the active account where it can; an unknown id is `404`, an unreadable config `500`. Each answers `provider`, `accountId` and `accountLabel`/`active` (or `removed`), never the token, and errors never quote the request. The POST routes need `Content-Type: application/json`.
  - Claude accounts through claude-swap (UsageBar): `POST /accounts/claude-swap/detect` (no body needed) looks for claude-swap's `cswap`: the configured `claudeSwapExecutablePath` when it still resolves, else the absolute `PATH` entries, uv's tool bin directory (`UV_TOOL_BIN_DIR`, `XDG_BIN_HOME`, `~/.local/bin`), `PIPX_BIN_DIR`, and the `claude-swap` environment under uv's tool directory (`UV_TOOL_DIR`, default `~/.local/share/uv/tools`) or pipx's (`PIPX_HOME`). Relative paths never count. When it finds one it saves the absolute path and `claudeSwapEnabled: true` (turning the integration back on if it was off) on the `claude` provider (under the config file's lock, only when either changes) and answers `{"installed": true, "executablePath", "enabled": true}`; otherwise `{"installed": false, "enabled", "message": "claude-swap is not installed."}` and the config is left alone. It runs nothing. It is listed on `/health` as `providerAccountAddClaudeSwap` and goes through the action token below. The extension calls it before **Add account…** on Claude and after its install terminal exits; it never installs anything itself.
  - `codexbar claude add-account` (UsageBar) is the helper **Add account…** opens in a terminal for Claude. It runs, in order, with the terminal's stdin and stdout and no shell: `cswap add` (saves the current Claude Code login), `claude auth login` (sign in to the other account), `cswap add` (saves it). The steps stay in the terminal's foreground process group (`posix_spawn`, no new group) so `claude auth login` can use the terminal; while one runs the helper ignores SIGINT/SIGQUIT and the step gets them at their defaults, so Ctrl-C stops the step (status 130). It stops at the first step that can't start or exits non-zero, printing `Step N of 3 failed: …`, and prints `done` otherwise, or a warning that nothing new was added when `cswap --list --json` after step 3 counts fewer accounts than expected: one more than before step 1 when Claude Code's current login (its `.claude.json` `oauthAccount`, matched by email and organization) was already saved, two more when it wasn't. Steps start with an empty signal mask, so a child that doesn't reset its own mask still gets Ctrl-C and SIGHUP. It never runs a logout. `cswap` is the configured path when it resolves, else detected as above; `claude` is `CLAUDE_CLI_PATH` when absolute, the absolute `PATH` entries, or the first of `~/.local/bin`, `~/.claude/local`, `~/.claude/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `/home/linuxbrew/.linuxbrew/bin`, `/opt/homebrew/bin` and `/usr/local/bin` that holds it (Anthropic's installer locations plus the directories the extension's Sign in searches).
  - Action token (UsageBar): every fork route that changes state (the `/accounts/*` POST routes, and later account routes) requires the `X-UsageBar-Action-Token` header to match the `USAGEBAR_SERVE_ACTION_TOKEN` environment variable serve was started with, compared in constant time; a missing or wrong token is `403`. Whoever starts serve picks the token (the GNOME extension uses 32 random bytes per spawn), so other local processes can't call these routes. Serve started without the variable refuses them all and leaves `providerAccountKinds`, `providerAccountList`, `providerAccountAddKey`, `providerAccountAddCliLogin`, `providerAccountAddClaudeSwap`, `providerAccountRename` and `providerAccountRemove` out of `/health`. They also refuse any request with an `Origin` header (`403`) and sit behind the dashboard token on non-loopback binds. The token is never logged. Every mutating fork route, including future ones, must call the shared guard `refuseUnlessMutatingForkRequestAllowed` (`CLIServeActionGuard.swift`) before reading its body. `/sync/push` predates it and stays outside it. Provider fetches get their environment without `USAGEBAR_SERVE_ACTION_TOKEN`, so provider CLIs don't inherit it. Any request that declares a `Content-Length` now has its body read (up to 64 KiB; a malformed, conflicting or larger length is `400`).
- `codexbar cache clear` clears local CodexBar caches.
  - `--cookies` removes cached browser-cookie headers from the CodexBar Keychain cache.
  - `--cookies --provider <id>` removes browser-cookie cache entries for that provider, including managed Codex account scopes.
  - `--cost` removes local cost-usage scan caches.
  - `--all` clears both cookies and cost caches. `--provider` is cookie-only and cannot be combined with `--cost` or `--all`.
- `codexbar cookie refresh` ignores the provider's current cookie caches while importing a replacement through its web strategy. A failed or interrupted import leaves existing cookies intact.
  - Choose exactly one of `--provider <id>` or `--all`; provider support comes from shared browser-cookie metadata rather than a fixed CLI list.
  - Prompt-capable Chromium imports require `--allow-keychain-prompt`. Without it, the command fails before cache mutation with an interactive-retry hint.
  - A six-hour Keychain-denial cooldown is bypassed only by that explicit acknowledgment flag. Output never includes cookie values.
  - Classified provider failures distinguish rejected sessions, permissions, rate limits, outages, network errors, and unreadable responses. Missing credentials retain the browser sign-in hint; disabled or denied Keychain access takes precedence. Hints never echo raw provider error messages.
  - Providers configured for Manual or Off cookie sources are skipped.
- `codexbar guard --provider <id>` gates automation on one provider's remaining quota.
  - `--min-remaining <percent>` sets the inclusive threshold (default: `10`; valid range: `0...100`).
  - `--window session|weekly` selects the primary/session window or secondary/weekly window (default: `session`).
  - `--timeout <seconds>` bounds the complete fetch (range: `0...86400`; default: `60`; `0` disables this guard-level deadline while provider-specific timeouts still apply).
  - `--json` emits the provider, window, remaining quota, threshold, decision, unavailable reason, and exit code; add `--pretty` for formatted JSON.
  - Stable guard exit codes: `0` means safe, `1` means below threshold, `64` (`EX_USAGE`) means invalid arguments, and `69` (`EX_UNAVAILABLE`) means the quota could not be checked or the selected window is unavailable. `--fail-open` changes only unavailable results from `69` to `0`; JSON still reports `decision: "unknown"` and the reason.
  - Guard fetches are read-only and use background interaction policy, matching `codexbar usage`; they never request interactive Keychain access.
- `codexbar sync create --server <url> [--token <enrollment-token>] [--name <display-name>] [--replace] [--yes]` creates a Machine Sync group (see `docs/machine-sync-protocol.md`).
  - Generates the Sync Group key locally, registers the group on the server, backfills this Machine's Spend, and prints the Pairing Link. The link is the recovery key: store it somewhere safe.
  - `codexbar sync create <enrollment-link> [--name <display-name>] [--replace] [--yes]` takes both values from one Enrollment Link (`codexbar-sync-enroll://<host>#<enrollment-token>`) instead of `--server` and `--token`. Pass `-` to read the link from stdin, so the token never shows up in the process list or shell history. A Pairing Link here fails with `reason: is_pairing_link`: use `sync pair` for it.
  - `--replace` moves a Machine that is already in a Sync Group to the new one; without it, that fails with `reason: already_paired`. Nothing local changes until the server accepts the new group, so a refused token leaves the Machine in the old one. It fails without contacting the server while a push is running. The Machine ID, display name, and Reporting Day carry over. The old Pairing Link is forgotten on this Machine (save it first with `codexbar sync link` if you still need it), and Spend already pushed stays on the old server.
  - `--token` is needed only when the server's `GET /v1/info` reports `enrollment: required`.
  - `http://` servers other than loopback print a warning (the bearer credential would travel unencrypted) and ask for confirmation; non-interactive runs need `--yes`.
  - Settings live in `sync.json` next to `config.json` (mode `0600`); the app and the CLI share its Machine ID.
- `codexbar sync pair <pairing-link> [--name <display-name>] [--yes]` joins an existing Sync Group from another Machine.
  - `codexbar sync pair -` reads the link from stdin instead, so it stays out of the process list and shell history.
  - Checks the server and the key (`GET /v1/info`, then `changes`) before saving anything, so a wrong or mistyped link leaves this Machine unpaired.
  - A `codexbar-sync+http://` link to a host that isn't loopback prints a warning and asks for confirmation; non-interactive runs need `--yes`.
  - Then backfills: one `day-*` blob per UTC day with Spend in the local logs, oldest first, going back no further than the server's `retentionDays` (400 days when the server doesn't say). If the backfill fails partway, the next `sync push` finishes it.
  - Re-pairing after leaving reuses the Machine ID in `sync.json`.
- `codexbar sync push` uploads today's and yesterday's UTC Spend Buckets plus the Machine profile, skipping blobs whose content hasn't changed.
  - Does nothing (and makes no network calls) until `sync create` or `sync pair` has run; exits non-zero with a hint.
  - The first push after `create` or `pair` is the backfill (see above).
  - `profile` is uploaded again whenever the last upload is 2 minutes old or more, even with no new Spend, so the server's Last Seen for an online Machine stays fresh. `coverageStart` never names a day older than the server keeps.
  - Takes an exclusive lock on `sync.lock`; a second concurrent push exits 0 without uploading.
  - Rate limits (`429`), server errors (`5xx`), and network errors back off exponentially from 60 s, capped at 15 minutes.
  - `--format json` prints `{"status":"pushed|locked|backing_off","uploaded":[...],"unchanged":n,"nextAttemptAt":...}`.
- `codexbar sync status [--timezone <iana-id>] [--day-start <hour>] [--json]` shows every Machine in the Sync Group.
  - For each Machine: display name, active (Last Seen under 5 minutes), today's and 30-day Spend (cost, tokens, requests), the 30-day split by provider and model, and Coverage as a date range (`coverageStart` to Last Seen, UTC dates).
  - Days are Reporting Days: the timezone and start hour from `"reportingDay": {"timeZone": "Europe/Berlin", "startHour": 4}` in `sync.json`, else the system timezone starting at midnight. The flags override both for one run.
  - Keeps a decrypted cache in `sync-cache.json` (mode `0600`) with the server's `changes` cursor, so later runs fetch only blobs written since.
  - When the Sync Server can't be read, it shows the last good data instead: the text starts with a `Stale:` note giving the data's age and the cause, and `--json` adds `error` and `reason`. It still exits 0, so scripts that need fresh data must check `error`. With no earlier data it fails with that error.
  - A blob that fails to decrypt or parse is left out entirely (its older copy too) and listed under the errors until a readable copy replaces it.
  - When the Sync Server set an expiry for the group, the text says how many days are left and the date. After it, pushes stop and the data stays readable for at least 30 days.
  - `--json` prints the same data for other surfaces: `generatedAt`, `reportingDay`, `today`, `expiresAt` (left out when the group never expires), `machines[]` (with `today`, `last30Days`, `models`, `days`, `coverage`, `daily`), `total` (every Spend's `costUSD` is `null` when it holds no priced Spend, and `costIncomplete` says some of it had no price), `errors` (unreadable blobs), and `refreshedAt` (last successful read of the Sync Server).
  - `daily[]` holds each Machine's Spend for up to 90 Reporting Days, oldest first, only days with Spend, and never days past the server's retention (400 days when the server reports none). It uses the same shape as a cost report's `daily[]`: `date`, `totalCost` (`null` when nothing that day was priced), `costIncomplete` (some Spend had no price, so `totalCost` is a lower bound), `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `totalTokens`, `requests`, and `providers[]` (ordered by provider ID) with `provider`, the same cost and token fields, and `modelBreakdowns[]` (`modelName`, `cost`, `totalTokens`; most expensive first, `cost` is `null` when unpriced). The other fields keep their 30-day window, and the text output doesn't show `daily`.
- `codexbar sync install-timer [--uninstall]` runs `sync push` in the background on a Machine without a desktop surface (VPS, SSH devbox).
  - Linux: writes `codexbar-sync-push.service` and `codexbar-sync-push.timer` to `~/.config/systemd/user/` (or `$XDG_CONFIG_HOME/systemd/user/`), then runs `systemctl --user daemon-reload` and `enable --now` on the timer. Pushes start 130-170 s apart (`OnUnitActiveSec=130s`, `RandomizedDelaySec=40s`).
  - No graphical session is needed, but a user timer stops when the user's last session ends. Run `loginctl enable-linger $USER` to keep it going; the command says so when lingering is off.
  - macOS: writes `~/Library/LaunchAgents/com.steipete.codexbar.sync-push.plist` (`StartInterval` 150 s, each run first sleeps 0-20 s) and bootstraps it into `gui/<uid>`, or `user/<uid>` when nobody is logged in at the screen.
  - Requires a paired Machine. Reinstalling replaces the files. The job runs the `codexbar` path that installed it.
  - `CODEXBAR_CONFIG`, `XDG_CONFIG_HOME`, `CODEX_HOME`, and `CLAUDE_CONFIG_DIR`, when set, are written into the job so it reads the same `sync.json` and the same Codex and Claude logs as the shell that installed it.
  - Each push takes the push lock, so the timer coexists with the desktop app or GNOME extension on the same Machine.
  - `--uninstall` stops the job and deletes only those files; `sync.json` and the Sync Group are untouched.
- `codexbar sync info --server <url>` asks a Sync Server (`GET /v1/info`, unauthenticated) whether creating a Sync Group needs an Enrollment Token. `--json` prints `server`, `host`, `protocols`, `supported`, `enrollment` (`none`, `optional`, or `required`), `operator`, `retentionDays`, and `cleartextWarning` (plain `http://` to a host that isn't loopback).
- `codexbar sync settings [--timezone <iana-id|system>] [--day-start <hour>] [--reset-reporting-day]` shows this Machine's local Machine Sync settings and, with the flags, saves its Reporting Day in `sync.json`. An option left out keeps its saved value. `--json` prints `paired`, `machineId`, `displayName`, `server` (the address only, never the Pairing Link), and `reportingDay` (`timeZone`, `startHour`, `effectiveTimeZone`). It makes no network calls.
- With `--json`, a failing `sync` command's error carries a `reason` next to `message`: the server's error code (`machine_limit`, `enrollment_expired`, `enrollment_invalid`, `enrollment_used`, `group_not_found`, ...) or a client one (`enrollment_required`, `cleartext_not_confirmed`, `already_paired`, `not_paired`, `network`, `invalid_address`, `invalid_key`, `invalid_enrollment_link`, `is_pairing_link`, ...). `create`, `pair`, and `rename` also add `pushErrorReason` when their follow-up push failed.
- `codexbar sync link` prints this Machine's Pairing Link on stdout and a warning on stderr: the link is the group key and the recovery key. `--json` prints `{"pairingLink","server"}`.
- `codexbar sync rename <display-name>` saves a new display name in `sync.json` and pushes `profile` right away so other Machines see it on their next read. Unpaired, it only saves the name for the next `pair`.
- `codexbar sync retire <machine-id-or-name>` marks another Machine as retired, for example after a reinstall.
  - Adds it to the group `retired` blob with read-modify-write: `GET` the blob and its ETag, add the entry, `PUT` with `If-Match`. A `412` means another Machine wrote first, so it re-reads and retries (up to 5 times). Other Machines' entries and unknown fields are kept.
  - Retired Machines still count toward totals and show as `retired` in `sync status`. A retired Machine that pushes again shows as active again; retiring it again hides it again.
  - The Machine is matched by Machine ID, else by display name (ignoring case). A name shared by several Machines is refused with their IDs. This Machine can't retire or forget itself; use `leave`.
- `codexbar sync forget <machine-id-or-name> [--yes]` deletes another Machine and all its blobs from the Sync Server (`DELETE /v1/groups/{id}/machines/{machine}`). It asks first; without a terminal, or with JSON output, it needs `--yes`.
- `codexbar sync leave [--yes]` unpairs this Machine: removes the Pairing Link from `sync.json` and deletes `sync-state.json` and `sync-cache.json`. Its data stays on the server, and the Machine ID and name are kept, so `sync pair` with the same link restores the same Machine. It asks first; `--yes` skips the question. Refused while a push holds `sync.lock`.
- `--provider <id|both|all>` (default: enabled providers in config; falls back to defaults when missing).
  - Use a registered [provider ID](provider-ids.md) or CLI alias. Enabled providers and ordering live in the config file.
  - With three or more providers enabled, the default stays scoped to enabled providers; use `--provider all` to query
    every registered provider.
  - `--account <label>` / `--account-index <n>` / `--all-accounts` (token accounts from config, or all visible Codex accounts for Codex; requires a single provider).
  - `--no-credits` (hide Codex credits in text output).
  - `--pretty` (pretty-print JSON).
  - `--status` (fetch provider status pages and include them in output).
  - `--antigravity-plan-debug` (debug: print Antigravity planInfo fields to stderr).
- `--source <auto|web|cli|oauth|api>` (default: `auto`).
    - `auto`: provider-specific fallback order from `docs/providers.md`.
    - `web`: web-only where that provider exposes an explicit web source; no CLI/API fallback. Browser import is macOS-only, while supported providers can use configured manual cookies on Linux.
    - `cli`: CLI/local-helper source where the provider exposes one (for example Codex RPC/PTy, Claude PTY, Kilo CLI fallback, Kiro CLI, local probes).
    - `oauth`: OAuth-backed source where supported (Codex, Claude, Vertex AI).
    - `api`: API-backed flow where supported; credentials may be API keys or existing tokens. See the complete [provider source table](providers.md#fetch-strategies-current) and each provider's guide for supported modes.
    - Output `source` reflects the strategy actually used (`openai-web`, `web`, `oauth`, `api`, `local`, `cli`, or provider CLI label).
    - Codex web: OpenAI web dashboard (usage limits, credits remaining, code review remaining, usage breakdown).
        - `--web-timeout <seconds>` (default: 60)
        - `--web-debug-dump-html` (writes HTML snapshots to `/tmp` when data is missing)
    - Claude web: claude.ai API (session + weekly usage, account metadata, and prepaid Usage credits balance when
      available).
      CLI Auto falls back to the installed Claude executable when web credentials are unavailable. This foreground
      command delegates authentication to Claude Code; the app keeps its stricter prompt-free background availability
      gate for scheduled refreshes.
    - Command Code web: commandcode.ai browser session cookies on macOS, or a configured manual cookie on Linux, for monthly credit usage.
    - OpenCode Go auto: local SQLite cost history on macOS and Linux with API usage-window enrichment when
      `OPENCODE_API_KEY` is configured, plus legacy manual-cookie web fallback.
    - Kilo auto: app.kilo.ai API first, then CLI auth fallback (`~/.local/share/kilo/auth.json`) on missing/unauthorized API credentials.
    - Linux: automatic browser import is not supported. Cursor `auto`/`cli` can read the signed-in app token, including Cursor and Grok Bot usage; explicit Cursor `web` requires a manual cookie. Other local sources and configured manual-cookie paths remain available where documented.
- Global flags: `-h/--help`, `-V/--version` (add `--json` for the version and capabilities as JSON), `-v/--verbose`, `--no-color`, `--log-level <trace|verbose|debug|info|warning|error|critical>`, `--json-output`, `--json-only`.
  - `--json-output`: JSONL logs on stderr (machine-readable).
  - `--json-only`: suppress non-JSON output; errors become JSON payloads.
- `codexbar config validate` checks the resolved config file for invalid fields.
  - `--format text|json`, `--pretty`, and `--json-only` are supported.
  - Warnings keep exit code 0; errors exit non-zero.
- `codexbar config dump` prints normalized config JSON with secrets redacted by default. `--show-secrets` explicitly includes raw credentials; `--pretty` formats the output.
- `codexbar hooks list` shows the local hook configuration; `--format json` and `--pretty` are supported.
- `codexbar hooks enable|disable` changes the explicit top-level opt-in switch in the local config file.
- `codexbar hooks test <event> --provider <id>` invokes matching enabled rules with a representative event. Hook
  commands run directly without a shell and receive `CODEXBAR_*` variables plus JSON on stdin. `--format json` and
  `--json-only` return structured per-rule results. See
  `docs/configuration.md#external-event-hooks` for the event, payload, timeout, and security contract.
- The macOS app and `hooks watch` emit `usage_updated` after a successful current refresh, throttled to at most
  one attempt per 600 seconds for each provider/account. Its primary and secondary positional quota windows include their cadence in
  minutes. Synthetic placeholder windows are omitted.
- `codexbar hooks watch` polls enabled providers and fires matching hooks on real quota and status transitions.
  Without it, hook rules only ever fire from the macOS app, so a headless install can configure hooks that never run.
  - `--interval <seconds>`: poll period. Default `300`, minimum `60`; a smaller value is rejected rather than
    clamped, because each tick fetches every selected provider.
  - `--provider <id|both|all>`: restrict polling; repeatable. Defaults to every enabled provider. `both` selects the primary providers; `all` selects every registered provider, including providers not enabled in the config.
  - `--format json`/`--json`/`--pretty`: emit each attempted event as JSON, excluding throttled candidates.
  - Events are edge-triggered against the previous poll, so a condition that merely persists (a saturated window,
    an ongoing outage) does not re-fire every tick. State is in-memory only: a restart re-establishes baselines and
    the first poll establishes each lane's transition baseline. A successful first poll can immediately attempt
    `usage_updated`. Repeated attempts within 600 seconds are dropped, including after command failure; no latest-value
    queue or trailing delivery is scheduled. Private account throttle keys are never included in event payloads.
  - Run `watch` as one continuous process. Repeated one-shot invocations cannot preserve transition baselines or event
    rate limits between polls.
  - Runs read-only, like `codexbar guard`: it never prompts for credentials. A failed refresh reports
    `refresh_failed` with a coarse category (`timeout`, `offline`, `auth_required`, `network_error`) and never
    forwards the raw provider error.
  - Stops cleanly on `SIGINT`/`SIGTERM`/`SIGHUP`.

### Token accounts
The CLI reads multi-account tokens from the same resolved config file as the app.
- Select a specific account: `--account <label>` (matches the label/email in the file).
- Select by index (1-based): `--account-index <n>`.
- Fetch all accounts for the provider: `--all-accounts`.
Account selection flags require a single provider (`--provider claude`, etc.).
For Claude, token accounts accept either `sessionKey` cookies or OAuth access tokens (`sk-ant-oat...`).
OAuth usage requires the `user:profile` scope; inference-only tokens will return an error.

### Codex accounts
For Codex, `--all-accounts` and `codexbar serve` enumerate the same visible accounts as the app switcher:
managed Codex accounts from `managed-codex-accounts.json` plus the live system account when present.
Each fetch is scoped to that account's Codex home before the normal Codex web/OAuth/CLI strategy runs, and JSON
payloads include the visible account label in `account`.

### Cost JSON payload
`codexbar cost --format json` emits an array of payloads (one per provider).

The saved app reporting period applies by default. `--period month-to-date|all` selects a calendar month or available source history; `--days N` always overrides it with rolling days. `/cost` follows the saved selection without restarting the server. See [cost reporting periods](cost-reporting-periods.md).

- `reportingPeriod`, `historyLabel`: semantic selection and its display label; `totals` describes that selected window.
- `provider`, `source` (`local` for Claude/Codex log scans, `web` for Cursor dashboard data), `updatedAt`
- `sessionTokens`, `sessionCostUSD`
- `last30DaysTokens`, `last30DaysCostUSD`: for histories longer than 30 days, totals for the latest 30 local calendar dates ending at `updatedAt` (today and the preceding 29 days). Histories of 30 days or fewer retain their available/requested-history totals. Missing amounts remain unavailable.
- `historyCoverageIsEstablished`: `true` when the displayed Codex history covers the requested window, including an established same-scope snapshot retained while a newer bounded scan catches up; `false` when only incomplete history is available.
- Cursor only: `meteredCostUSD` — what Cursor's plan actually deducts over the full requested window, alongside the API-rate estimate in `totals.totalCost`.
- `daily[]`: `date`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `totalTokens`, `totalCost`, `modelsUsed`, `modelBreakdowns[]` (`modelName`, `cost`)
- Codex only: `projects[]`: `name`, `path`, `totalTokens`, `totalCost`, `daily[]`, `modelBreakdowns[]`, `sources[]`
- `totals`: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `totalTokens`, `totalCost`. These totals, `daily[]`, and `projects[]` retain the full requested window described by `historyDays`.
- Claude/Vertex preliminary proxy records without final usage are excluded from totals. A positive optional `incompleteRequestCount` appears on the provider, `totals`, affected `daily[]`, and affected `modelBreakdowns[]`; complete-only payloads keep their previous shape. Known amounts remain partial subtotals, while incomplete-only amounts stay unavailable. Text output and the web dashboard mark these subtotals **Incomplete**. Usage & Spend exports include the same optional count on affected currency groups, providers, and model rows.
- `error`: structured provider error when a fetch fails (for example Cursor requested while its cookie source is Off).

## Example usage
```
codexbar                          # text, respects app toggles
codexbar --provider claude        # force Claude
codexbar --provider all           # query all registered providers
codexbar --format json --pretty   # machine output
codexbar --format json --provider both
codexbar cost                     # saved app period, otherwise 30 days + today
codexbar cost --period month-to-date --json
codexbar cost --period all --json
codexbar cost --days 90           # choose a 1...365 day cost window
codexbar cost --provider codex --group-by project
codexbar cost --provider codex --group-by session
codexbar cost --provider claude --format json --pretty
codexbar guard --provider codex --min-remaining 20 --window weekly --json
codexbar cost --provider cursor   # Cursor dashboard cost (API-rate + Cursor-metered)
codexbar dashboard | jq '.providers[] | {id, windows, error}'
codexbar serve --port 8080        # localhost HTTP JSON server
codexbar serve --request-timeout 0 # disable serve request deadlines
CODEXBAR_DASHBOARD_TOKEN=YOUR_TOKEN codexbar serve # token-gated dashboard snapshot
CODEXBAR_DASHBOARD_TOKEN=... codexbar serve --host 0.0.0.0 --allow-plain-http # LAN, cleartext accepted
COPILOT_API_TOKEN=... codexbar --provider copilot --format json --pretty
codexbar --status                 # include status page indicator/description
codexbar --provider codex --source oauth --format json --pretty
codexbar --provider codex --source web --format json --pretty
codexbar --provider codex --all-accounts --format json --pretty
codexbar --provider claude --account steipete@gmail.com
codexbar --provider claude --all-accounts --format json --pretty
codexbar --json-only --format json --pretty
codexbar --provider gemini --source api --format json --pretty
KILO_API_KEY=... codexbar --provider kilo --source api --format json --pretty
MOONSHOT_API_KEY=... codexbar --provider moonshot --source api --format json --pretty
codexbar config validate --format json --pretty
codexbar config dump --pretty
printf '%s' "$OPENAI_ADMIN_KEY" | codexbar config set-api-key --provider openai --stdin
codexbar config enable --provider grok
codexbar config set-source --provider claude --source cli
codexbar config set-source --provider claude --source auto
codexbar cache clear --cookies
codexbar cache clear --cookies --provider claude
codexbar cache clear --all --format json --pretty
codexbar cookie refresh --provider opencodego --allow-keychain-prompt
```

`config set-source` writes the provider's `source` in the resolved config file, using the same
store as Settings. It accepts the provider names and aliases used by `config enable`, and rejects
sources not offered by that provider's fetch plan. `--source auto` removes the override. Provider
enablement, credentials, and other config fields are preserved. JSON output includes `provider`,
`displayName`, `enabled`, `source`, and `configPath`; `source` reports `auto` after clearing an override.
Invalid arguments are rejected before reading or writing the config, leaving any existing file byte-identical.
Successful writes use the shared store's normal defaults and JSON formatting; setter output contains no credentials.

### Sample output (text)
```
== Codex 0.6.0 (codex-cli) ==
Session: 72% left [========----]
Pace: 12% in deficit | Expected 16% used | Projected empty in 2h 30m
Resets today at 2:15 PM
Weekly: 41% left [====--------]
Pace: 6% in reserve | Expected 47% used | Lasts until reset
Resets Fri at 9:00 AM
Credits: 112.4 left

== Claude Code 2.0.58 (web) ==
Session: 88% left [==========--]
Pace: On pace | Expected 13% used | Lasts until reset
Resets tomorrow at 1:00 AM
Weekly: 63% left [=======-----]
Pace: On pace | Expected 37% used | Runs out in 4d
Resets Sat at 6:00 AM
Sonnet: 95% left [===========-]
Account: user@example.com
Plan: Pro

== Kilo (cli) ==
Credits: 60% left [=======-----]
40/100 credits
Plan: Kilo Pass Pro
Activity: Auto top-up: visa
Note: Using CLI fallback
```

### Sample output (JSON, pretty)
```json
{
  "provider": "codex",
  "version": "0.6.0",
  "source": "openai-web",
  "status": { "indicator": "none", "description": "Operational", "updatedAt": "2025-12-04T17:55:00Z", "url": "https://status.openai.com/" },
  "usage": {
    "primary": { "usedPercent": 28, "windowMinutes": 300, "resetsAt": "2025-12-04T19:15:00Z" },
    "secondary": { "usedPercent": 59, "windowMinutes": 10080, "resetsAt": "2025-12-05T17:00:00Z" },
    "tertiary": null,
    "updatedAt": "2025-12-04T18:10:22Z",
    "identity": {
      "providerID": "codex",
      "accountEmail": "user@example.com",
      "accountOrganization": null,
      "loginMethod": "plus"
    },
    "accountEmail": "user@example.com",
    "accountOrganization": null,
    "loginMethod": "plus"
  },
  "pace": {
    "primary": { "stage": "ahead", "deltaPercent": 12, "expectedUsedPercent": 16, "willLastToReset": false, "etaSeconds": 9000, "summary": "12% in deficit | Expected 16% used | Projected empty in 2h 30m" },
    "secondary": { "stage": "slightlyBehind", "deltaPercent": -6, "expectedUsedPercent": 47, "willLastToReset": true, "summary": "6% in reserve | Expected 47% used | Lasts until reset" }
  },
  "credits": { "remaining": 112.4, "updatedAt": "2025-12-04T18:10:21Z" },
  "antigravityPlanInfo": null,
  "openaiDashboard": {
    "signedInEmail": "user@example.com",
    "codeReviewRemainingPercent": 100,
    "creditEvents": [
      { "id": "00000000-0000-0000-0000-000000000000", "date": "2025-12-04T00:00:00Z", "service": "CLI", "creditsUsed": 123.45 }
    ],
    "dailyBreakdown": [
      {
        "day": "2025-12-04",
        "services": [{ "service": "CLI", "creditsUsed": 123.45 }],
        "totalCreditsUsed": 123.45
      }
    ],
    "updatedAt": "2025-12-04T18:10:21Z"
  }
}
```

Grok purchased Extra Usage Credits appear in usage JSON as `usage.providerCost.balance` with
`currencyCode: "USD"` when the CLI proxy supplies a valid wallet. The amount is dollars (`1446` cents → `14.46`),
separate from quota percentages; zero is retained and unavailable or invalid balances are omitted. The balance-only
`used`/`limit` fields are zero and do not describe spending or a budget. See [Grok](grok.md#purchased-credits-in-cli-json).

## Exit codes
- 0: success
- 2: provider missing (binary not on PATH)
- 3: parse/format error
- 4: CLI timeout
- 1: unexpected failure

For `codexbar dashboard`, `0` includes a valid partial snapshot whose provider rows contain errors. The command exits
non-zero only when it cannot produce a valid snapshot document.

## Notes
- CLI uses the config file for enabled providers, ordering, and secrets.
- CLI binary discovery checks explicit overrides, captured login PATH, inherited PATH, and known install paths before falling back to an interactive shell probe.
- Automatic executable discovery and child PATHs use absolute directories only; empty, `.` and relative entries are ignored. Install CLIs in an absolute PATH directory. Explicit executable overrides and shell startup files remain trusted user configuration.
- Bundled helpers and plugin resources are located relative to the resolved running executable, including symlinked CLI installations, rather than the invocation directory.
- Shell discovery drains stdout and stderr within its existing timeout, but rejects incomplete captures and stdout larger than 1 MiB instead of parsing a truncated path. Keep shell startup output quiet if automatic binary discovery fails.
- Reset lines follow the in-app reset time display setting when available (default: countdown).
- Text output uses ANSI colors when stdout is a rich TTY; disable with `--no-color` or `NO_COLOR`/`TERM=dumb`.
- Copilot CLI queries require an API token via config `apiKey` or `COPILOT_API_TOKEN`.
- OpenAI API charts require an Admin API key for organization costs/usage. Normal API keys can only use the legacy balance fallback.
- Claude Admin API charts require an Anthropic Admin API key (`sk-ant-admin...` or `ANTHROPIC_ADMIN_KEY`).
- Codex CLI `auto` tries the OpenAI web dashboard, then Codex CLI RPC/PTy; the app’s Codex `auto` path prefers OAuth when credentials are present, then CLI.
- Claude CLI `auto` tries web, then CLI PTY; the app’s Claude `auto` path prefers OAuth, then CLI, then web.
- Kilo text output splits identity into `Plan:` and `Activity:` lines; in `--source auto`, resolved CLI fetches add
  `Note: Using CLI fallback`.
- Kilo auto-mode failures include a fallback-attempt summary line in text mode (API attempt then CLI attempt).
- OpenAI web requires a signed-in `chatgpt.com` session in a supported browser or a manual cookie header. No passwords are stored; CodexBar reuses cookies.
- Safari cookie import may require granting CodexBar Full Disk Access (System Settings → Privacy & Security → Full Disk Access).
- The `openaiDashboard` JSON field is normally sourced from the app’s cached dashboard snapshot; `--source auto|web` refreshes it live via WebKit using a per-account cookie store.

## Managed Codex accounts (macOS)

`codexbar codex-accounts list --json` lists managed account UUIDs, emails, and whether each readable
saved identity matches the current system authentication. It never emits tokens or private home paths.
Listing also works on Linux (UsageBar); `promote` stays macOS only.

`codexbar codex-accounts add` (UsageBar) adds a managed account from a terminal, as the app's
**Add account** does: it makes a new home under the account store's `managed-codex-homes` folder, runs
Codex's own `codex login` there (argument array, no shell, `CODEX_HOME` set to the new home and the login
shell's PATH ahead of the caller's, as the app does, so an npm or nvm `codex` finds `node`; attached to
the terminal so the browser sign-in works as usual), reads the new login's email and workspace, and
records it in the account store, replacing an account with the same email and workspace. It prints
`Done.` or the step that failed; on any failure, including Ctrl-C and closing the terminal mid-login, it
removes the new home. It exits 0, 1 for a failed step, or 128 + the signal that stopped the login (130
for Ctrl-C). The system
Codex home (`~/.codex` or `CODEX_HOME`) is never read or written. Unlike the app it doesn't ask which
workspace to use when a login has several; it keeps the one the login names. The GNOME extension runs
it in a terminal for **Add account…** on the Codex card (the `cli-login` kind on `/accounts/kinds`).
`codex login` runs in the terminal's foreground process group, so it can read the terminal, and Ctrl-C
stops it while the helper stays to clean up and print `Failed:`. It also runs on the macOS CLI.

`codexbar codex-accounts promote <uuid-or-email>` explicitly promotes one managed account to system
authentication. Use the exact UUID when several accounts share an email. Promotion preserves the
current live credentials in their managed account (or imports that account) before publishing the
target's authentication through the private atomic writer. Missing, unreadable, conflicting, or
workspace-mismatched state fails without replacing live authentication. Participating app/CLI
account-store writers share a nonblocking process lock and report contention rather than waiting for
each other. The operating system releases the lock if a process exits or crashes; do not delete the
lock file. A changed live or selected managed auth file detected before replacement requires retrying
the operation. External writers do not share this lock, so avoid running `codex login` concurrently.

This command does not add accounts, sign in, rotate accounts automatically, change the app's display
selection, or restart existing Codex processes. Already-running processes may retain their old identity.
External Codex clients do not participate in CodexBar's process lock.

Both commands use local account metadata and auth files only: they do not access Keychain, import
browser cookies, or make provider requests. `CODEX_HOME` selects the system destination; the managed
account list still comes from CodexBar's account store for the current macOS user.
The destination must be separate from every managed home, including symlink aliases, so preservation
cannot be overwritten by the promotion itself. If it is a managed home, unset `CODEX_HOME` or choose
a separate live home before promoting.

Promotion does not renew expired credentials. Use **Reauthenticate** on the affected managed row in
Settings → Providers → Codex, or run `CODEX_HOME='/absolute/path/to/that/managed/home' codex login`
with that account's existing home and select the intended workspace. Ordinary browser login remains
available when device-code login is disabled. There is no `codex-accounts reauth` command or automatic
managed-workspace renewal: a safe CLI flow also needs staged login, post-login identity/workspace
validation, and a locked commit that rejects a removed or changed account.
