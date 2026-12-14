#!/usr/bin/env bash
# Towerline's macOS menu bar helper, towerline-menubar: plain Swift, built with the Xcode command line tools'
# swiftc, no package manager and nothing to download.
#
#   menubar/build.sh               this Mac's architecture, into menubar/.build/towerline-menubar
#   menubar/build.sh --universal   Apple silicon and Intel in one file (the release's)
#   menubar/build.sh --check       build, then check it draws the CLI's samples (docs/samples/ls*.json, which a CLI
#                                  test keeps, and test/*.json) as test/describe.txt says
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
fi
