#!/usr/bin/env bash
set -euo pipefail
out="$1"
repo="${2:-}"
here="$(cd "$(dirname "$0")" && pwd)"
if [[ -z "${repo:-}" ]]; then
  repo="$(cd "$here/../.." && pwd)"
  if [[ ! -d "$repo/blood/claphost" && -d "$repo/fixtures" ]]; then
    real="$(readlink -f "$repo/fixtures")"
    repo="$(cd "$(dirname "$real")" && pwd)"
  fi
fi
want="$(cd "$repo" && find blood/claphost blood/vsthost blood/pluginhost/prepare-assets.sh blood/pluginhost/testdata/fixture-src blood/pluginhost/testdata/plugins blood/pluginhost/testdata/abi -follow -type f -not -path '*/.blood/*' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)"
exe=""
gain_vst3="vst3-valid/testgain.vst3/Contents/x86_64-linux/testgain.so"
multi_vst3="vst3-multi-valid/testmulti.vst3/Contents/x86_64-linux/testmulti.so"
case "$(uname -s)" in
  Darwin)
    gain_vst3="vst3-valid/testgain.vst3/Contents/MacOS/testgain"
    multi_vst3="vst3-multi-valid/testmulti.vst3/Contents/MacOS/testmulti"
    ;;
  MINGW*|MSYS*|CYGWIN*)
    exe=".exe"
    gain_vst3="vst3-valid/testgain.vst3/Contents/x86_64-win/testgain.vst3"
    multi_vst3="vst3-multi-valid/testmulti.vst3/Contents/x86_64-win/testmulti.vst3"
    ;;
esac
if [[ -f "$out/.ready" && "$(cat "$out/.ready")" == "$want" && -f "$out/build/clap-host$exe" && -f "$out/build/vst3-host$exe" && -f "$out/fixtures/clap-valid/testsynth.clap" ]]; then
  exit 0
fi
if ! command -v clang >/dev/null 2>&1; then
  echo "no C compiler: test plugins cannot be built" >&2
  exit 3
fi
mkdir -p "$out"
lock="$out.lock"
while ! mkdir "$lock" 2>/dev/null; do sleep 1; done
cleanup() { rm -rf "$out/stage.$$" "$out.lock"; }
trap cleanup EXIT
if [[ -f "$out/.ready" && "$(cat "$out/.ready")" == "$want" && -f "$out/build/clap-host$exe" && -f "$out/build/vst3-host$exe" && -f "$out/fixtures/clap-valid/testsynth.clap" ]]; then
  exit 0
fi
stage="$out/stage.$$"
mkdir -p "$stage/build" "$stage/fixtures" "$stage/work/blood"
cp -a "$repo/blood/claphost" "$repo/blood/vsthost" "$stage/work/blood/"
printf 'Workspace { members: ["claphost", "vsthost"] }\n' > "$stage/work/blood/workspace.blood"
(cd "$stage/work/blood" && "${BLOOD:-blood}" build claphost -o "$stage/build/clap-host$exe" >&2 && "${BLOOD:-blood}" build vsthost -o "$stage/build/vst3-host$exe" >&2)
rm -rf "$stage/work"
fx="$stage/fixtures"
mkdir -p "$fx/clap-valid" "$fx/clap-multi-valid" "$fx/corrupt" "$fx/crash" "$fx/empty" "$fx/$(dirname "$gain_vst3")" "$fx/$(dirname "$multi_vst3")" "$fx/hang"
info_plist() {
  printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' \
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' \
    '<plist version="1.0"><dict>' \
    "<key>CFBundleExecutable</key><string>$1</string>" \
    "<key>CFBundleIdentifier</key><string>dev.soundloop.$1</string>" \
    "<key>CFBundlePackageType</key><string>BNDL</string>" \
    '</dict></plist>' > "$2/Contents/Info.plist"
}
if [[ "$(uname -s)" == Darwin ]]; then
  info_plist testgain "$fx/vst3-valid/testgain.vst3"
  info_plist testmulti "$fx/vst3-multi-valid/testmulti.vst3"
fi
: > "$fx/empty/.keep"
printf 'not a plugin\n' > "$fx/corrupt/text.clap"
: > "$fx/corrupt/empty.clap"
build_plugin() {
  local src="$1" dst="$2"
  case "$(uname -s)" in
    Darwin)
      clang -std=c11 -O2 -dynamiclib -fvisibility=hidden -ffp-contract=off -I "$repo/blood/pluginhost/testdata/abi" "$src" -lm -o "$dst"
      ;;
    MINGW*|MSYS*|CYGWIN*)
      clang -std=c11 -O2 -shared -fuse-ld=lld -ffp-contract=off -I "$repo/blood/pluginhost/testdata/abi" "$src" -o "$dst"
      rm -f "${dst%.*}.lib" "${dst%.*}.exp" "${dst%.*}.pdb"
      ;;
    *)
      clang -std=c11 -O2 -shared -fPIC -fvisibility=hidden -ffp-contract=off -I "$repo/blood/pluginhost/testdata/abi" "$src" -lm -o "$dst"
      ;;
  esac
}
build_plugin "$repo/blood/pluginhost/testdata/plugins/testsynth.c" "$fx/clap-valid/testsynth.clap"
build_plugin "$repo/blood/pluginhost/testdata/plugins/testgain.c" "$fx/clap-valid/testgain.clap"
build_plugin "$repo/blood/pluginhost/testdata/plugins/testmulti.c" "$fx/clap-multi-valid/testmulti.clap"
build_plugin "$repo/blood/pluginhost/testdata/plugins/scancrash.c" "$fx/crash/scancrash.clap"
build_plugin "$repo/blood/pluginhost/testdata/plugins/vst3/testgain.c" "$fx/$gain_vst3"
build_plugin "$repo/blood/pluginhost/testdata/fixture-src/vst3_multi.c" "$fx/$multi_vst3"
build_plugin "$repo/blood/pluginhost/testdata/fixture-src/hanginit.c" "$fx/hang/hanginit.clap"
for f in "$fx/clap-valid/testsynth.clap" "$fx/clap-valid/testgain.clap" "$fx/clap-multi-valid/testmulti.clap" "$fx/crash/scancrash.clap" "$fx/$gain_vst3" "$fx/$multi_vst3" "$fx/hang/hanginit.clap"; do
  strip "$f" 2>/dev/null || true
done
digest() { printf '%s %s\n' "$1" "$(sha256sum "$2" | cut -d' ' -f1)"; }
{
  digest ae9aee900d903d5530ef62f514a394d29fd7e5d246a7850a80a6cb80ab498793 "$fx/clap-valid/testgain.clap"
  digest 928da542bad6e00ff5e2ecde95e8fc51fa8c6b2d836a49026c032b0125124f9c "$fx/clap-valid/testsynth.clap"
  digest 2fa19f163918916f28d1586441cb3c9628c17bb2c473164f365c341aaa2a2303 "$fx/$gain_vst3"
  digest ca674fcf9aa0c57256dd08e6896b550f99142e345eaf08d821554a2799ccead7 "$fx/crash/scancrash.clap"
  digest 16805387fd06ef1f7e93327a66684a121a87649e91b89e57c0e680c6ccd0385f "$fx/hang/hanginit.clap"
} > "$out/digests"
rm -rf "$out/build" "$out/fixtures"
mv "$stage/build" "$out/build"
mv "$stage/fixtures" "$out/fixtures"
printf '%s\n' "$want" > "$out/.ready"
