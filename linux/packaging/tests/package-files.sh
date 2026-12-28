#!/bin/sh
# Checks the files of the full UsageBar packages (build-packages.sh):
#
#   package-files.sh PACKAGE_DIR
#
# PACKAGE_DIR holds one usagebar_*.deb and one usagebar-*.rpm of the same
# build. Both must hold the same files, their extension the same JavaScript as
# the extensions.gnome.org ZIP, and none of the UI smoke. Needs dpkg-deb,
# rpm2cpio, cpio, unzip and python3; installs nothing.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$here/lib.sh"
repo=$(cd "$here/../../.." && pwd)
gnome=$repo/linux/usagebar-gnome
uuid=usagebar@felipearosr.github.io
[ $# -eq 1 ] || fail "usage: package-files.sh PACKAGE_DIR"
packages=$(cd "$1" && pwd)

set -- "$packages"/usagebar_*.deb
if [ $# -ne 1 ] || [ ! -f "$1" ]; then fail "expected exactly one usagebar_*.deb"; fi
deb=$1
set -- "$packages"/usagebar-[0-9]*.rpm
if [ $# -ne 1 ] || [ ! -f "$1" ]; then fail "expected exactly one usagebar-*.rpm"; fi
rpm=$1

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/deb" "$work/rpm" "$work/zip" "$work/js"
dpkg-deb -x "$deb" "$work/deb"
rpm2cpio "$rpm" > "$work/rpm.cpio"
(cd "$work/rpm" && cpio -idm --quiet < "$work/rpm.cpio")
python3 "$gnome/tools/ego-zip.py" build --no-lint --out "$work" >/dev/null
unzip -q "$work/$uuid.shell-extension.zip" -d "$work/zip"

say "the .deb and the .rpm hold the same files"
diff -r "$work/deb" "$work/rpm" || fail "the packages differ"

ext=$work/deb/usr/share/gnome-shell/extensions/$uuid
say "their JavaScript is the ZIP's"
cp "$ext"/*.js "$work/js/"
mkdir "$work/zip-js"
cp "$work"/zip/*.js "$work/zip-js/"
diff -r "$work/zip-js" "$work/js" || fail "the packages' JavaScript differs from the ZIP's"
[ -z "$(find "$ext" -mindepth 2 -name '*.js')" ] || fail "JavaScript below the extension's directory"

say "the UI smoke is left out"
for name in uismoke.js fakeserve.js; do
    [ -z "$(find "$work/deb" "$work/zip" -name "$name")" ] || fail "$name is shipped"
done
if grep -rnE 'ui-smoke-loader:|USAGEBAR_UI_SMOKE_' "$ext" "$work/zip"; then fail "the UI smoke loader is shipped"; fi

say "the rest of the extension is there"
for file in stylesheet.css metadata.json schemas/gschemas.compiled; do
    [ -s "$ext/$file" ] || fail "no $file"
done
diff -r "$gnome/$uuid/icons" "$ext/icons" || fail "the icons differ from the checkout's"

say "package files OK"
