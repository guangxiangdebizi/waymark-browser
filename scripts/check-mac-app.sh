#!/bin/bash
# On a Mac where Waymark was opened from Applications: macOS lists it by its own name and place, once, and the process that was
# opened is the one that answers. Used by .github/workflows/macos-install.yml.
#   check-mac-app.sh [bundle] [port]
set -eu
bundle=${1:-/Applications/Waymark.app} port=${2:-9510}
listed=$(lsappinfo list)
field() { printf '%s\n' "$listed" | grep -c -F "$1" || true; }
pid=$(curl -fs "http://127.0.0.1:$port/health" | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')
echo "Waymark answers as process $pid"
[ "$(field "bundle path=\"$bundle\"")" = 1 ] || { echo "It is not listed exactly once at $bundle"; printf '%s\n' "$listed" | grep 'bundle path'; exit 1; }
[ "$(field 'bundleID="com.github.Electron"')" = 0 ] || { echo "macOS still knows an Electron"; exit 1; }
printf '%s\n' "$listed" | grep -A4 -F "\"Waymark\" ASN" | grep -F "pid = $pid " || { echo "The process macOS calls Waymark is another one"; exit 1; }
codesign --verify --deep --strict "$bundle"
open "$bundle"
sleep 3
[ "$(lsappinfo list | grep -c -F "bundle path=\"$bundle\"")" = 1 ] || { echo "A second click started a second program"; exit 1; }
echo "macOS lists Waymark once, at $bundle"
