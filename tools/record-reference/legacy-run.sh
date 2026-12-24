#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $(git rev-parse HEAD:studio) == 7c4e5ebf5075a03d9dc3cbffde2935ba048cd443 ]] &&
  [[ $(git rev-parse HEAD:bun.lock) == e04c02e62833d650a55d7a2d3cb7ce211c1a2007 ]] &&
  [[ $(git rev-parse HEAD:package.json) == fb5dca00568e807f90a0dc0a1143286c074d3390 ]] &&
  git diff --quiet HEAD -- studio bun.lock package.json &&
  [[ -z $(git ls-files --others --exclude-standard -- studio) ]] ||
  { echo 'The reference recorder requires the unchanged Soundloop 381f247 sources.' >&2; exit 1; }
[[ $(bun --version) == 1.4.5 ]] || { echo 'Requires Bun 1.4.5' >&2; exit 1; }
mkdir -p artifacts/blood-rewrite/tmp fixtures/blood
export SOUNDLOOP_HOME
SOUNDLOOP_HOME=$(mktemp -d "$PWD/artifacts/blood-rewrite/tmp/record-home.XXXXXX")
unset SOUNDLOOP_REGISTRY SOUNDLOOP_PLUGIN_PATH SOUNDLOOP_KERNELS
bun -e 'const m=await Bun.file("fixtures/blood/origin.json").json()
for (const r of m.recorders) {
  const file=Bun.file("tools/reference/"+r.name)
  if (new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex")!==r.sha256)
    throw Error("Reference exporter changed: "+r.name)
}'
for file in record capture boundaries media render; do bun "tools/reference/$file.mjs"; done
