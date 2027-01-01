$ErrorActionPreference = 'Stop'
if ($args.Count -lt 1) { Write-Error 'usage: prepare-assets.ps1 OUT_DIR [REPO_DIR]'; exit 2 }
$out = $args[0]
$repo = if ($args.Count -gt 1 -and $args[1]) { $args[1] } else { (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path }
if (-not (Test-Path (Join-Path $repo 'blood/claphost')) -and (Test-Path (Join-Path $repo 'fixtures'))) {
  $real = (Resolve-Path (Join-Path $repo 'fixtures')).Path
  $repo = (Resolve-Path (Join-Path $real '..')).Path
}
$sources = @(
  'blood/claphost', 'blood/vsthost', 'blood/pluginhost/prepare-assets.sh',
  'blood/pluginhost/prepare-assets.ps1',
  'blood/pluginhost/testdata/fixture-src', 'blood/pluginhost/testdata/plugins',
  'blood/pluginhost/testdata/abi'
)
$latest = [DateTime]::MinValue
foreach ($rel in $sources) {
  $p = Join-Path $repo $rel
  if (Test-Path -LiteralPath $p -PathType Leaf) {
    $t = (Get-Item -LiteralPath $p).LastWriteTimeUtc
    if ($t -gt $latest) { $latest = $t }
  } elseif (Test-Path -LiteralPath $p) {
    foreach ($f in Get-ChildItem -LiteralPath $p -Recurse -File) {
      if ($f.FullName -like '*\.blood\*') { continue }
      if ($f.LastWriteTimeUtc -gt $latest) { $latest = $f.LastWriteTimeUtc }
    }
  }
}
$want = "$($latest.Ticks)"
$ready = Join-Path $out '.ready'
$hostClap = Join-Path $out 'build/clap-host.exe'
$hostVst = Join-Path $out 'build/vst3-host.exe'
$synth = Join-Path $out 'fixtures/clap-valid/testsynth.clap'
function IsReady {
  try {
    if (-not (Test-Path -LiteralPath $ready -PathType Leaf)) { return $false }
    $raw = Get-Content -Raw -LiteralPath $ready -ErrorAction Stop
    if ($null -eq $raw -or $raw.Trim() -ne $want) { return $false }
    (Test-Path -LiteralPath $hostClap -PathType Leaf) -and
    (Test-Path -LiteralPath $hostVst -PathType Leaf) -and
    (Test-Path -LiteralPath $synth -PathType Leaf)
  } catch {
    $false
  }
}
if (IsReady) { exit 0 }
if (-not (Get-Command clang -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine('no C compiler: test plugins cannot be built')
  exit 3
}
if (-not (Test-Path -LiteralPath $out -PathType Container)) {
  try { New-Item -ItemType Directory -Force -Path $out | Out-Null } catch {}
}
$lock = "$out.lock"
$locked = $false
for ($i = 0; $i -lt 600; $i++) {
  try { New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null; $locked = $true; break } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $locked) {
  [Console]::Error.WriteLine("timed out waiting for lock $lock")
  exit 1
}
$stage = Join-Path $out ("stage." + $PID)
function Cleanup {
  Remove-Item -Recurse -Force -LiteralPath $stage -ErrorAction SilentlyContinue
  if ($locked) { Remove-Item -Recurse -Force -LiteralPath $lock -ErrorAction SilentlyContinue }
}
try {
  if (IsReady) { exit 0 }
  $blood = if ($env:BLOOD) { $env:BLOOD } else { 'blood' }
  New-Item -ItemType Directory -Force -Path "$stage/build", "$stage/fixtures", "$stage/work/blood" | Out-Null
  Copy-Item -Recurse -Force (Join-Path $repo 'blood/claphost'), (Join-Path $repo 'blood/vsthost') "$stage/work/blood"
  [IO.File]::WriteAllText("$stage/work/blood/workspace.blood", 'Workspace { members: ["claphost", "vsthost"] }')
  Push-Location "$stage/work/blood"
  try {
    & $blood build claphost -o "$stage/build/clap-host.exe" 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'build claphost failed' }
    & $blood build vsthost -o "$stage/build/vst3-host.exe" 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'build vsthost failed' }
  } finally { Pop-Location }
  Remove-Item -Recurse -Force "$stage/work" -ErrorAction SilentlyContinue
  $fx = "$stage/fixtures"
  $gainVst3 = 'vst3-valid/testgain.vst3/Contents/x86_64-win/testgain.vst3'
  $multiVst3 = 'vst3-multi-valid/testmulti.vst3/Contents/x86_64-win/testmulti.vst3'
  foreach ($d in @('clap-valid', 'clap-multi-valid', 'corrupt', 'crash', 'empty', 'hang', (Split-Path -Parent $gainVst3), (Split-Path -Parent $multiVst3))) {
    New-Item -ItemType Directory -Force -Path (Join-Path $fx $d) | Out-Null
  }
  [IO.File]::WriteAllBytes((Join-Path $fx 'empty/.keep'), [byte[]]@())
  [IO.File]::WriteAllText((Join-Path $fx 'corrupt/text.clap'), "not a plugin`n")
  [IO.File]::WriteAllBytes((Join-Path $fx 'corrupt/empty.clap'), [byte[]]@())
  $abiDir = Join-Path $repo 'blood/pluginhost/testdata/abi'
  function Build-Plugin([string]$src, [string]$dst) {
    $dir = Split-Path -Parent $dst
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    & clang -std=c11 -O2 -shared -fuse-ld=lld '-Wl,/timestamp:0' -ffp-contract=off -I $abiDir (Join-Path $repo $src) -o $dst
    if ($LASTEXITCODE -ne 0) { throw "clang failed for $src" }
    Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue | Where-Object {
      $_.Name -like '*.pdb' -or $_.Name -like '*.exp' -or $_.Name -like '*.lib' -or $_.Name -like '*.old'
    } | Remove-Item -Force -ErrorAction SilentlyContinue
  }
  Build-Plugin 'blood/pluginhost/testdata/plugins/testsynth.c' "$fx/clap-valid/testsynth.clap"
  Build-Plugin 'blood/pluginhost/testdata/plugins/testgain.c' "$fx/clap-valid/testgain.clap"
  Build-Plugin 'blood/pluginhost/testdata/plugins/testmulti.c' "$fx/clap-multi-valid/testmulti.clap"
  Build-Plugin 'blood/pluginhost/testdata/plugins/scancrash.c' "$fx/crash/scancrash.clap"
  Build-Plugin 'blood/pluginhost/testdata/plugins/vst3/testgain.c' "$fx/$gainVst3"
  Build-Plugin 'blood/pluginhost/testdata/fixture-src/vst3_multi.c' "$fx/$multiVst3"
  Build-Plugin 'blood/pluginhost/testdata/fixture-src/hanginit.c' "$fx/hang/hanginit.clap"
  function Digest([string]$key, [string]$path) {
    $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
    "$key $h"
  }
  $digests = @(
    (Digest 'ae9aee900d903d5530ef62f514a394d29fd7e5d246a7850a80a6cb80ab498793' "$fx/clap-valid/testgain.clap"),
    (Digest '928da542bad6e00ff5e2ecde95e8fc51fa8c6b2d836a49026c032b0125124f9c' "$fx/clap-valid/testsynth.clap"),
    (Digest '2fa19f163918916f28d1586441cb3c9628c17bb2c473164f365c341aaa2a2303' "$fx/$gainVst3"),
    (Digest 'ca674fcf9aa0c57256dd08e6896b550f99142e345eaf08d821554a2799ccead7' "$fx/crash/scancrash.clap"),
    (Digest '16805387fd06ef1f7e93327a66684a121a87649e91b89e57c0e680c6ccd0385f' "$fx/hang/hanginit.clap")
  )
  [IO.File]::WriteAllText("$stage/digests", (($digests -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$stage/.ready", "$want`n", [Text.UTF8Encoding]::new($false))
  Remove-Item -Recurse -Force "$out/build", "$out/fixtures" -ErrorAction SilentlyContinue
  Move-Item -Force "$stage/build" "$out/build"
  Move-Item -Force "$stage/fixtures" "$out/fixtures"
  Move-Item -Force "$stage/digests" "$out/digests"
  Move-Item -Force "$stage/.ready" $ready
} finally {
  Cleanup
}
