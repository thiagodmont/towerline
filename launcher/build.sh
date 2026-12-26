#!/usr/bin/env bash
# Towerline's launcher for macOS, towerline-launcher (launcher.c says what it is for): plain C, built with the Xcode
# command line tools' compiler.
#
#   launcher/build.sh               this Mac's architecture, into launcher/.build/towerline-launcher
#   launcher/build.sh --universal   Apple silicon and Intel in one file (the release's)
#   launcher/build.sh --check       build, then check what it does (test/launcher.test.ts)
#
# OUT=folder puts it elsewhere. It's signed ad hoc, as the CLI is.
set -euo pipefail
cd "$(dirname "$0")"

case "$#${1:-}" in
0 | 1--universal | 1--check) ;;
*)
  echo "usage: launcher/build.sh [--universal | --check]" >&2
  exit 2
  ;;
esac
if [ "$(uname -s)" != Darwin ]; then
  echo "launcher: towerline-launcher is macOS only" >&2
  exit 1
fi

out=${OUT:-.build}
mkdir -p "$out"
out=$(cd "$out" && pwd)
bin="$out/towerline-launcher"
archs=(-arch "$(uname -m)")
if [ "${1:-}" = --universal ]; then archs=(-arch arm64 -arch x86_64); fi
# As old a macOS as the menu bar's helper runs on.
xcrun clang -std=c11 -Os -Wall -Wextra -Werror -mmacosx-version-min=13.0 "${archs[@]}" -o "$bin" launcher.c
# What codesign says is shown when it fails (not its "replacing existing signature" every time).
if ! said=$(codesign --force --sign - --identifier towerline-launcher "$bin" 2>&1); then
  echo "$said" >&2
  exit 1
fi
echo "launcher: $bin ($(lipo -archs "$bin"))" >&2

if [ "${1:-}" = --check ]; then
  cd ..
  TOWERLINE_LAUNCHER="$bin" ./node_modules/.bin/bun test --timeout 60000 test/launcher.test.ts
fi
