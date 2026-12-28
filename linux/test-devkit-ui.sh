#!/usr/bin/env bash
# Headless GNOME Shell UI smoke for the UsageBar extension.
# USAGEBAR_UI_SMOKE_APP_THEME=auto|codexbar|light|system (default system) and
# USAGEBAR_UI_SMOKE_COLOR_SCHEME=prefer-light|prefer-dark pick the look.
# USAGEBAR_UI_SMOKE_NO_CLI=1 forces the missing-CLI onboarding state even when
# a codexbar CLI is installed (honoured only during a smoke run).
# CODEXBAR_BIN=linux/usagebar-gnome/tests/stub-codexbar runs against an offline
# stub CLI (a relative path is resolved against the current directory); add STUB_CODEXBAR_SYNC=0 for one without Machine Sync (upstream's).
# USAGEBAR_UI_SMOKE_EXPECT_SYNC=0|1 asserts which of the two the run sees.
# USAGEBAR_UI_SMOKE_ACCOUNTS=1 with STUB_CODEXBAR_ACCOUNTS=1 checks a provider
# card with two Provider Accounts; add USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 and
# STUB_CODEXBAR_CLAUDE_SWAP=1 to also check Claude's claude-swap slots, and
# USAGEBAR_UI_SMOKE_CLAUDE_SWAP_ADD=1 with STUB_CODEXBAR_CLAUDE_SWAP_ADD=1,
# USAGEBAR_UI_SMOKE_TERMINAL=tests/stub-terminal and USAGEBAR_UI_SMOKE_UV=tests/stub-uv
# to then add a Claude account through the install offer and the add helper.
# Add USAGEBAR_UI_SMOKE_CLAUDE_SWITCH=1 and STUB_CODEXBAR_CLAUDE_SWITCH=1 (with
# the claude-swap ones) to switch the active Claude account through its
# progress phases, or USAGEBAR_UI_SMOKE_CLAUDE_REAUTH and
# STUB_CODEXBAR_CLAUDE_REAUTH (both 1 or both sole, with
# STUB_CODEXBAR_CLAUDE_SWITCH=1) to re-authenticate it instead.
# USAGEBAR_UI_SMOKE_ICON_SOURCE=1 with STUB_CODEXBAR_ACCOUNTS=3 checks the
# panel icon source and per-account notifications.
# USAGEBAR_UI_SMOKE_CODEX_ACCOUNTS=1 with STUB_CODEXBAR_CODEX_ACCOUNTS=1 checks
# the Codex card with the everyday login and two managed accounts; with
# USAGEBAR_UI_SMOKE_CODEX_ADD=1, STUB_CODEX_BIN=tests/stub-codex and
# USAGEBAR_UI_SMOKE_TERMINAL=tests/stub-terminal it then adds one through
# Add account… (cli-login) and checks the card refreshes.
# USAGEBAR_UI_SMOKE_LOGOS=1, with USAGEBAR_LOGO_PACK_BASE_URL and
# USAGEBAR_LOGO_PACK_VERSION, clicks through the offer to download provider
# logos; the script's own last run serves a pack built from this checkout.
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# gnome-shell runs from another directory, and the extension falls through to
# the installed CLI when CODEXBAR_BIN isn't executable from there. A relative
# stub path would then run the real CLI against the real config, so resolve
# it here and refuse anything that isn't an executable file.
if [[ -n ${CODEXBAR_BIN:-} ]]; then
  [[ $CODEXBAR_BIN == /* ]] || CODEXBAR_BIN="$PWD/$CODEXBAR_BIN"
  if [[ ! -f $CODEXBAR_BIN || ! -x $CODEXBAR_BIN ]]; then
    echo "CODEXBAR_BIN is not an executable file: $CODEXBAR_BIN" >&2
    exit 2
  fi
  export CODEXBAR_BIN
fi
extension_dir="$repo_dir/linux/usagebar-gnome/usagebar@felipearosr.github.io"
artifact_dir="${1:-$(mktemp -d /tmp/codexbar-ui-smoke.XXXXXX)}"
result_path="$artifact_dir/result.json"
log_path="$artifact_dir/gnome-shell.log"
session_log_path="$artifact_dir/session.log"
screenshot_path="$artifact_dir/cost-dashboard.png"
dconf_profile="$artifact_dir/dconf-profile"
assert_script="$repo_dir/linux/usagebar-gnome/tests/assert-ui-smoke.mjs"
# shellcheck source=linux/reap-serve.sh
source "$repo_dir/linux/reap-serve.sh"

mkdir -p "$artifact_dir"
rm -f "$result_path" "$screenshot_path" "$artifact_dir/terminal.log" # a reused dir must not pass on a stale result
glib-compile-schemas "$extension_dir/schemas"
# A data directory of its own: it holds the extension link, and no logo pack
# downloaded on this machine (~/.local/share/usagebar/icons) leaks in.
export XDG_DATA_HOME=$artifact_dir/data
rm -rf "$XDG_DATA_HOME"
mkdir -p "$XDG_DATA_HOME/gnome-shell/extensions"
ln -sfn "$extension_dir" "$XDG_DATA_HOME/gnome-shell/extensions/usagebar@felipearosr.github.io"
# A config directory of its own too: dconf keeps the database named below in
# it, so smokes running at the same time don't change each other's settings.
# The CLI's config.json moves with it; CODEXBAR_CONFIG would point back at the
# real one.
unset CODEXBAR_CONFIG
export XDG_CONFIG_HOME=$artifact_dir/xdg-config
rm -rf "$XDG_CONFIG_HOME"
mkdir -p "$XDG_CONFIG_HOME"
printf 'user-db:codexbar_ui_smoke\n' > "$dconf_profile"

# servelimit.js binds serve to the user service in the shell's cgroup. When
# that service is dead but left processes behind (a script it started detached,
# say, and this smoke under it), systemd stops each serve 2 s after it starts.
# A scope of its own takes the shell out of such a service.
shell_scope=()
own_cgroup=$(< /proc/self/cgroup)
if [[ $own_cgroup == */user@*.service/*.service ]] &&
    ! systemctl --user is-active --quiet "${own_cgroup##*/}" &&
    systemd-run --user --scope --quiet --collect -- true 2> /dev/null; then
    shell_scope=(systemd-run --user --scope --quiet --collect --)
fi

status=0
GSETTINGS_SCHEMA_DIR="$extension_dir/schemas" dbus-run-session -- bash -c '
    set -euo pipefail
    result_path=$1
    log_path=$2
    screenshot_path=$3
    dconf_profile=$4
    shift 4 # what is left runs the shell in a scope, if it needs one

    export DCONF_PROFILE=$dconf_profile
    export USAGEBAR_UI_SMOKE_RESULT=$result_path
    # Fresh settings look like a first run: the extension would turn on Claude
    # and Codex when their logins exist, and the shell open its welcome dialog.
    gsettings set org.gnome.shell.extensions.usagebar providers-bootstrapped true
    gsettings set org.gnome.shell welcome-dialog-last-shown-version 999
    # No request to a provider status page leaves the run.
    gsettings set org.gnome.shell.extensions.usagebar status-checks-enabled false
    gsettings set org.gnome.shell.extensions.usagebar app-theme "${USAGEBAR_UI_SMOKE_APP_THEME:-system}"
    # The shell style the system theme inherits: prefer-light or prefer-dark.
    if [[ -n ${USAGEBAR_UI_SMOKE_COLOR_SCHEME:-} ]]; then
        gsettings set org.gnome.desktop.interface color-scheme "$USAGEBAR_UI_SMOKE_COLOR_SCHEME"
    fi
    gsettings set org.gnome.shell enabled-extensions \
        "[\"usagebar@felipearosr.github.io\"]"

    "$@" gnome-shell --headless --virtual-monitor 1024x900 >"$log_path" 2>&1 &
    shell_pid=$!
    cleanup() {
        kill -TERM "$shell_pid" 2>/dev/null || true
        wait "$shell_pid" 2>/dev/null || true
    }
    trap cleanup EXIT

    # A good run takes about 20 s on a busy host.
    for _ in $(seq 1 600); do
        if [[ -s $result_path ]]; then
            break
        fi
        if ! kill -0 "$shell_pid" 2>/dev/null; then
            echo "GNOME Shell exited before the UI smoke test completed" >&2
            break
        fi
        sleep 0.1
    done

    if [[ ! -s $result_path ]]; then
        echo "Timed out waiting for the UsageBar UI smoke result" >&2
        sed -n "1,240p" "$log_path" >&2
        exit 1
    fi

    if [[ ! -s $screenshot_path ]]; then
        echo "The UI smoke test did not produce a screenshot" >&2
        exit 1
    fi

    if grep -En "JS ERROR|Extension .* had error|usagebar-ui-smoke: FAIL" "$log_path"; then
        echo "GNOME Shell reported an extension error" >&2
        exit 1
    fi
' bash "$result_path" "$log_path" "$screenshot_path" "$dconf_profile" "${shell_scope[@]}" \
    >"$session_log_path" 2>&1 || status=$?
# This run's own data directory marks the serve it started.
reap_serve "XDG_DATA_HOME=$XDG_DATA_HOME"
if (( status != 0 )); then
    if [[ -s $result_path ]]; then
        node "$assert_script" "$result_path" >&2 || true
    fi
    sed -n '1,240p' "$session_log_path" >&2
    exit 1
fi

node "$assert_script" "$result_path"

printf 'Screenshot: %s\n' "$screenshot_path"
printf 'Result: %s\n' "$result_path"
printf 'Log: %s\n' "$log_path"
printf 'Session log: %s\n' "$session_log_path"

# The extensions.gnome.org build ships without provider logos; run the smoke
# again with them hidden so the provider names shown instead are covered too.
if [[ -z ${USAGEBAR_HIDE_PROVIDER_ICONS:-} ]]; then
    printf '\nRe-running the UI smoke with provider logos hidden\n'
    USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 "$0" "$artifact_dir/no-logos"
fi

# On a light shell: system and auto take the generated light palette, codexbar
# must stay dark navy. On a dark shell: auto stays navy, light takes the light
# palette anyway.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    for app_theme in system auto codexbar; do
        printf '\nRe-running the UI smoke with the %s theme on a light shell\n' "$app_theme"
        USAGEBAR_UI_SMOKE_APP_THEME=$app_theme USAGEBAR_UI_SMOKE_COLOR_SCHEME=prefer-light \
            USAGEBAR_UI_SMOKE_NESTED=1 \
            "$0" "$artifact_dir/light-$app_theme"
    done
    for app_theme in auto light; do
        printf '\nRe-running the UI smoke with the %s theme on a dark shell\n' "$app_theme"
        USAGEBAR_UI_SMOKE_APP_THEME=$app_theme USAGEBAR_UI_SMOKE_COLOR_SCHEME=prefer-dark \
            USAGEBAR_UI_SMOKE_NESTED=1 \
            "$0" "$artifact_dir/dark-$app_theme"
    done
fi

# Upstream's CLI has no Machine Sync: run once more against the offline stub
# without it, so the popover must show no Machines tab and send no /sync/*.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke against a CLI without Machine Sync\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_SYNC=0 USAGEBAR_UI_SMOKE_EXPECT_SYNC=0 \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/no-machine-sync"
fi

# Two Provider Accounts for one provider: the offline stub advertises account
# rows, and the OpenRouter card must show one block per account.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke against a CLI with two Provider Accounts\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_ACCOUNTS=1 USAGEBAR_UI_SMOKE_ACCOUNTS=1 \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/provider-accounts"
fi

# Managed Codex accounts: the everyday login and two managed accounts, one
# failing, must share one Codex card.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke against a CLI with managed Codex accounts\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_CODEX_ACCOUNTS=1 USAGEBAR_UI_SMOKE_CODEX_ACCOUNTS=1 \
        USAGEBAR_UI_SMOKE_CODEX_ADD=1 STUB_CODEX_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codex" \
        USAGEBAR_UI_SMOKE_TERMINAL="$repo_dir/linux/usagebar-gnome/tests/stub-terminal" \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/codex-accounts"
fi

# claude-swap slots as Claude Provider Accounts: the Claude card must show one
# block per slot, the active one marked and the other stale.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke against a CLI with claude-swap accounts\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_ACCOUNTS=1 STUB_CODEXBAR_CLAUDE_SWAP=1 \
        USAGEBAR_UI_SMOKE_ACCOUNTS=1 USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/claude-swap-accounts"
fi

# Add account… on Claude (#172): detect, the install offer, then the add
# helper, through a stand-in terminal that exits at once (so only the marker
# can say when each run ended) and a stand-in uv that installs nothing.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke to add a Claude account through claude-swap\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_ACCOUNTS=1 STUB_CODEXBAR_CLAUDE_SWAP=1 STUB_CODEXBAR_CLAUDE_SWAP_ADD=1 \
        USAGEBAR_UI_SMOKE_ACCOUNTS=1 USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 USAGEBAR_UI_SMOKE_CLAUDE_SWAP_ADD=1 \
        USAGEBAR_UI_SMOKE_TERMINAL="$repo_dir/linux/usagebar-gnome/tests/stub-terminal" \
        USAGEBAR_UI_SMOKE_UV="$repo_dir/linux/usagebar-gnome/tests/stub-uv" \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/claude-swap-add"
fi

# Switching the active Claude account: Switch on an inactive claude-swap slot
# shows both progress phases, then the refreshed rows name the new active
# account; a failing switch leaves its error on the row.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke to switch the active Claude account\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_ACCOUNTS=1 STUB_CODEXBAR_CLAUDE_SWAP=1 STUB_CODEXBAR_CLAUDE_SWITCH=1 \
        USAGEBAR_UI_SMOKE_ACCOUNTS=1 USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 USAGEBAR_UI_SMOKE_CLAUDE_SWITCH=1 \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/claude-switch"
fi

# Re-authenticating the active Claude account (#187): it holds another
# account's login, and Re-authenticate repairs it without a switch. Once among
# three claude-swap slots and once as the only one, which has a plain card.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    for reauth in 1 sole; do
        printf '\nRe-running the UI smoke to re-authenticate the active Claude account (%s)\n' "$reauth"
        CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
            STUB_CODEXBAR_ACCOUNTS=1 STUB_CODEXBAR_CLAUDE_SWAP=1 STUB_CODEXBAR_CLAUDE_SWITCH=1 \
            STUB_CODEXBAR_CLAUDE_REAUTH=$reauth \
            USAGEBAR_UI_SMOKE_ACCOUNTS=1 USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 USAGEBAR_UI_SMOKE_CLAUDE_REAUTH=$reauth \
            USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
            "$0" "$artifact_dir/claude-reauth-$reauth"
    done
fi

# A third account with the most headroom: the panel chip follows the icon
# source, and notifications name each account.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke for the panel icon source and account notifications\n'
    CODEXBAR_BIN="$repo_dir/linux/usagebar-gnome/tests/stub-codexbar" \
        STUB_CODEXBAR_ACCOUNTS=3 USAGEBAR_UI_SMOKE_ICON_SOURCE=1 \
        USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/icon-source"
fi

# The extensions.gnome.org build offers to download the logos it leaves out:
# serve a pack built from this checkout and click through the offer.
if [[ -z ${USAGEBAR_UI_SMOKE_NESTED:-} ]]; then
    printf '\nRe-running the UI smoke to download the provider logos\n'
    pack_dir=$artifact_dir/logo-pack-assets
    pack_version=0.0.0-smoke
    "$repo_dir/linux/release/package-logos.sh" "$pack_version" "$pack_dir" \
        "usagebar-provider-icons-$pack_version.json" > /dev/null
    port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
    python3 -m http.server --bind 127.0.0.1 --directory "$pack_dir" "$port" \
        > "$artifact_dir/logo-pack-server.log" 2>&1 &
    server_pid=$!
    trap 'kill "$server_pid" 2> /dev/null || true' EXIT
    USAGEBAR_LOGO_PACK_BASE_URL=http://127.0.0.1:$port USAGEBAR_LOGO_PACK_VERSION=$pack_version \
        USAGEBAR_UI_SMOKE_LOGOS=1 USAGEBAR_HIDE_PROVIDER_ICONS=1 USAGEBAR_UI_SMOKE_NESTED=1 \
        "$0" "$artifact_dir/logo-download"
fi
