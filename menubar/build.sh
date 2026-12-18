#!/usr/bin/env bash
# Towerline's macOS menu bar helper, towerline-menubar: plain Swift, built with the Xcode command line tools'
# swiftc, no package manager and nothing to download.
#
#   menubar/build.sh               this Mac's architecture, into menubar/.build/towerline-menubar
#   menubar/build.sh --universal   Apple silicon and Intel in one file (the release's)
#   menubar/build.sh --check       build, then check it draws the CLI's samples (docs/samples/ls*.json, which a CLI
#                                  test keeps, and test/*.json) as test/describe.txt says, and knows another helper
#                                  whose file is gone, as an upgrade leaves the one it replaces
#
# OUT=folder puts it elsewhere. It's signed ad hoc, as the CLI is.
# To try it: TOWERLINE_MENUBAR=menubar/.build/towerline-menubar pnpm start menu
set -euo pipefail
cd "$(dirname "$0")"

case "${1:-}" in
"" | --universal | --check) ;;
*)
  echo "usage: menubar/build.sh [--universal | --check]" >&2
  exit 2
  ;;
esac
if [ $# -gt 1 ]; then
  echo "usage: menubar/build.sh [--universal | --check]" >&2
  exit 2
fi

if [ "$(uname -s)" != Darwin ]; then
  echo "menubar: towerline-menubar is macOS only" >&2
  exit 1
fi

# The oldest macOS it runs on.
MACOS=13.0
out=${OUT:-.build}
mkdir -p "$out"
bin="$out/towerline-menubar"

compile() { xcrun swiftc -O -swift-version 5 -target "$1-apple-macos$MACOS" -o "$2" Sources/*.swift; }

if [ "${1:-}" = --universal ]; then
  compile arm64 "$out/towerline-menubar-arm64"
  compile x86_64 "$out/towerline-menubar-x86_64"
  lipo -create -output "$bin" "$out/towerline-menubar-arm64" "$out/towerline-menubar-x86_64"
  rm "$out/towerline-menubar-arm64" "$out/towerline-menubar-x86_64"
else
  compile "$(uname -m)" "$bin"
fi
# What codesign says is shown when it fails (not its "replacing existing signature" every time).
if ! said=$(codesign --force --sign - --identifier towerline-menubar "$bin" 2>&1); then
  echo "$said" >&2
  exit 1
fi
echo "menubar: $bin ($(lipo -archs "$bin"))" >&2

if [ "${1:-}" = --check ]; then
  # A fixed time: the samples' jobs started a little before it.
  now=1800000180000
  if ! "$bin" --describe "$now" ../docs/samples/ls*.json test/*.json | diff -u test/describe.txt -; then
    echo "menubar: it draws the samples differently from test/describe.txt (above). If the CLI's answer changed on" >&2
    echo "menubar: purpose, write it again (in menubar/): $bin --describe $now ../docs/samples/ls*.json test/*.json > test/describe.txt" >&2
    exit 1
  fi
  echo "menubar: it draws every sample as test/describe.txt says" >&2

  # A helper that runs, then its file deleted, as Homebrew does: only once it says it waits, as macOS kills a program
  # whose file goes while it's still loading.
  old=$(mktemp -d)
  mkfifo "$old/says"
  cp "$bin" "$old/towerline-menubar"
  "$old/towerline-menubar" --wait >"$old/says" &
  pid=$!
  disown "$pid"
  trap 'kill "$pid" 2>/dev/null || true; rm -rf "$old"' EXIT
  read -r -t 30 said <"$old/says" || said=
  [ "$said" = waiting ] || { echo "menubar: the helper to know didn't start" >&2; exit 1; }
  "$bin" --is-helper "$pid" || { echo "menubar: it doesn't know a helper that runs" >&2; exit 1; }
  rm "$old/towerline-menubar"
  "$bin" --is-helper "$pid" || { echo "menubar: it doesn't know a helper whose file was deleted: an upgrade's icon wouldn't replace the old one" >&2; exit 1; }
  if "$bin" --is-helper "$$"; then echo "menubar: it takes a shell for a helper" >&2; exit 1; fi
  echo "menubar: it knows the helper it replaces, its file deleted or not" >&2
fi
