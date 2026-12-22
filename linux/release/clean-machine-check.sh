#!/bin/sh
# Clean-machine check for a UsageBar pre-release (#49, linux/RELEASING.md step 4).
# Run as your normal user inside a fresh Fedora GNOME VM:
#
#   sh clean-machine-check.sh 1.1.0-rc.5
#
# Covers the scriptable half: download, checksums, CLI install and version,
# extension install, tray binary. It reads no provider accounts or credentials.
# The visual checks (enable, popover, logos, Machine Sync page) are listed at the end.
#
# `check && ok … || bad …` is safe here: ok always succeeds. The tildes are only printed.
# shellcheck disable=SC2015,SC2088
set -eu

V=${1:?usage: sh clean-machine-check.sh <version, e.g. 1.1.0-rc.5>}
REPO=felipearosr/UsageBar
TAG=usagebar-v$V
# The upstream version the tag was built on, as `codexbar --version` prints it.
BASE=$(curl -fsSL "https://raw.githubusercontent.com/$REPO/$TAG/version.env" | sed -n 's/^MARKETING_VERSION=//p')
[ -n "$BASE" ] || { echo "can't read version.env at $TAG" >&2; exit 1; }
DIR=$HOME/usagebar-$V
UUID=usagebar@felipearosr.github.io
pass=0 fail=0
ok() { pass=$((pass + 1)); printf 'PASS  %s\n' "$*"; }
bad() { fail=$((fail + 1)); printf 'FAIL  %s\n' "$*"; }

echo "== 0. Clean machine?"
if command -v swift >/dev/null 2>&1; then bad "swift is installed: not a clean machine"; else ok "no Swift toolchain"; fi
if command -v codexbar >/dev/null 2>&1; then bad "codexbar already on PATH: $(command -v codexbar)"; else ok "no codexbar on PATH yet"; fi
if gnome-extensions list 2>/dev/null | grep -qx "$UUID"; then bad "extension already installed"; else ok "extension not installed yet"; fi

echo "== 1. Download every asset of $TAG"
mkdir -p "$DIR" && cd "$DIR"
curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/$TAG" -o release.json
grep -q '"prerelease": *true' release.json && ok "published as a pre-release" || bad "not marked pre-release"
grep -oE '"browser_download_url": *"[^"]*"' release.json | sed 's/.*"\([^"]*\)"$/\1/' > urls.txt
echo "   $(wc -l < urls.txt) assets"
# GitHub encodes the '@' in the extension zip's URL as %40; save it under its real name.
while read -r u; do curl -fsSL -o "$(basename "$u" | sed 's/%40/@/g')" "$u"; done < urls.txt
rm release.json urls.txt
for f in usagebar-cli-$V-linux-x86_64.tar.gz usagebar-cli-$V-linux-aarch64.tar.gz \
         "$UUID-$V.shell-extension.zip" UsageBarTray-$V-linux-x86_64.tar.gz \
         UsageBarTray-$V-linux-aarch64.tar.gz usagebar-provider-icons-$V.json; do
    [ -f "$f" ] && [ -f "$f.sha256" ] && ok "asset + checksum: $f" || bad "missing $f or $f.sha256"
done

echo "== 2. Checksums"
if sha256sum -c ./*.sha256; then ok "all checksums verify"; else bad "checksum mismatch"; fi

echo "== 3. Install the CLI with the documented command"
curl -fsSL "https://raw.githubusercontent.com/$REPO/$TAG/linux/packaging/install-cli.sh" | sh -s -- "$V"
PATH=$HOME/.local/bin:$PATH
got=$(codexbar --version 2>/dev/null || true)
[ "$got" = "CodexBar $BASE+usagebar.$V" ] && ok "codexbar --version: $got" || bad "codexbar --version: '$got' (want 'CodexBar $BASE+usagebar.$V')"
# The libcurl line is known and harmless (linux/INSTALL.md); anything else isn't.
noise=$(codexbar --version 2>&1 >/dev/null | grep -v 'libcurl.*no version information available' || true)
[ -z "$noise" ] && ok "--version prints nothing unexpected on stderr" || bad "stderr noise on every run: $noise"
codexbar sync --help 2>/dev/null | grep -q pair && ok "sync --help lists the Machine Sync commands" || bad "sync --help failed or lists no pair command"
case ":$(sh -lc 'echo $PATH'):" in *":$HOME/.local/bin:"*) ok "~/.local/bin is on the login PATH" ;; *) bad "~/.local/bin is NOT on the login PATH (the extension may not find codexbar)" ;; esac

echo "== 4. Install the extension from the zip"
gnome-extensions install --force "$UUID-$V.shell-extension.zip" && ok "gnome-extensions install" || bad "gnome-extensions install failed"
meta=$HOME/.local/share/gnome-shell/extensions/$UUID/metadata.json
want=$(echo "$V" | sed 's/-/ /')
grep -q "\"version-name\": *\"$want\"" "$meta" && ok "installed version-name is '$want'" || bad "version-name in $meta isn't '$want'"

echo "== 5. Tray binary"
arch=$(uname -m)
tar -xzf "UsageBarTray-$V-linux-$arch.tar.gz"
tv=$("./UsageBarTray-$V-linux-$arch/codexbar-tray" --version 2>&1 || true)
case "$tv" in *"codexbar-tray $V"*) ok "tray --version: $tv" ;; *) bad "tray --version: '$tv'" ;; esac

echo
echo "== $pass passed, $fail failed"
cat <<EOF

Now by hand (RELEASING.md step 4):
  a. Log out and back in, then:  gnome-extensions enable $UUID
  b. The panel shows UsageBar; the popover shows usage once you sign in to a provider CLI.
  c. The popover offers "Show provider logos?" -> Download -> logos appear on the panel chips
     and the All tab; Settings -> General -> Provider logos says "Downloaded (version $V)".
  d. Settings -> Machine Sync loads with no "Unknown command" error.
  e. Tray: on a non-GNOME session run $DIR/UsageBarTray-$V-linux-$arch/codexbar-tray,
     or note it as skipped.
  f. journalctl --user -b -g usagebar --no-pager | tail -50   # file anything red under #36
EOF
[ "$fail" -eq 0 ]
