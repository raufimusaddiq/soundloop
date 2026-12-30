#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="$repo/artifacts/blood-rewrite/tmp/pluginhost-build"
work="$repo/artifacts/blood-rewrite/tmp/pluginhost-hostwork"
rm -rf "$work"
exe=""
if [[ "$(uname -s)" == MINGW* || "$(uname -s)" == MSYS* || "$(uname -s)" == CYGWIN* ]]; then exe=".exe"; fi
mkdir -p "$work/blood" "$out"
cp -a "$repo/blood/claphost" "$repo/blood/vsthost" "$work/blood/"
printf 'Workspace { members: ["claphost", "vsthost"] }\n' > "$work/blood/workspace.blood"
(cd "$work/blood" && "${BLOOD:-blood}" build claphost -o "$out/clap-host$exe" && "${BLOOD:-blood}" build vsthost -o "$out/vst3-host$exe")
