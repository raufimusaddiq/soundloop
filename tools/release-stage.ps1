#!/usr/bin/env pwsh
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repo

function Usage { Write-Error 'Usage: tools/release-stage.ps1 [--out DIR] BIN_DIR [VERSION]'; exit 2 }
$out = ''
$bin = ''
$version = ''
$i = 0
while ($i -lt $args.Count) {
  $a = $args[$i]
  if ($a -eq '--out') {
    if ($i + 1 -ge $args.Count) { Usage }
    $out = $args[$i + 1]; $i += 2
  } elseif ($a -in @('-h', '--help')) {
    'Usage: tools/release-stage.ps1 [--out DIR] BIN_DIR [VERSION]'; exit 0
  } elseif ($a.StartsWith('-')) { Usage
  } elseif ($bin -eq '') { $bin = $a; $i++
  } elseif ($version -eq '') { $version = $a; $i++
  } else { Usage }
}
if ($bin -eq '') { Usage }
if (-not (Test-Path -LiteralPath $bin -PathType Container)) { Write-Error "release-stage: binary directory not found: $bin"; exit 1 }
$bin = (Resolve-Path -LiteralPath $bin).Path
$appVersion = ([regex]::Match((Get-Content -Raw 'blood/entry/entry.blood'), 'pub const VERSION: str = "([^"]*)"').Groups[1].Value).Trim()
$bloodVersion = ([regex]::Match((Get-Content -Raw 'blood/workspace.blood'), '(?m)^\s*toolchain: "([^"]*)"').Groups[1].Value).Trim()
if ($appVersion -eq '') { Write-Error 'release-stage: no VERSION in blood/entry/entry.blood'; exit 1 }
if ($bloodVersion -eq '') { Write-Error 'release-stage: no toolchain in blood/workspace.blood'; exit 1 }
if ($version -eq '') { $version = $appVersion }
if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$') { Write-Error "release-stage: invalid version $version"; exit 1 }
if ($out -eq '') { $out = Join-Path $repo 'artifacts' }
New-Item -ItemType Directory -Force -Path $out | Out-Null
$name = "soundloop-$version-windows-x64"
$stage = Join-Path $out $name
if (Test-Path -LiteralPath $stage) { Remove-Item -Recurse -Force -LiteralPath $stage }
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'skills/soundloop'), (Join-Path $stage 'notices') | Out-Null

$app = ''
foreach ($candidate in @('soundloop-blood.exe', 'soundloop.exe')) {
  $p = Join-Path $bin $candidate
  if ((Test-Path -LiteralPath $p -PathType Leaf) -and -not ((Get-Item -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    $app = $p; break
  }
}
if ($app -eq '') { Write-Error "release-stage: missing executable soundloop.exe or soundloop-blood.exe in $bin"; exit 1 }
$hosts = @($app, (Join-Path $bin 'clap-host.exe'), (Join-Path $bin 'vst3-host.exe'))
foreach ($f in $hosts) {
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { Write-Error "release-stage: expected regular executable $(Split-Path -Leaf $f) in $bin"; exit 1 }
  if ((Get-Item -LiteralPath $f).Length -le 0) { Write-Error "release-stage: empty binary $f"; exit 1 }
  $bytes = [IO.File]::ReadAllBytes($f)
  if ($bytes.Length -lt 64 -or $bytes[0] -ne 0x4d -or $bytes[1] -ne 0x5a) { Write-Error "release-stage: $f is not a PE binary"; exit 1 }
  $pe = [BitConverter]::ToInt32($bytes, 0x3c)
  if ($pe + 26 -gt $bytes.Length -or $bytes[$pe] -ne 0x50 -or $bytes[$pe + 1] -ne 0x45 -or $bytes[$pe + 2] -ne 0 -or $bytes[$pe + 3] -ne 0) { Write-Error "release-stage: $f has no PE header"; exit 1 }
  if ([BitConverter]::ToUInt16($bytes, $pe + 4) -ne 0x8664) { Write-Error "release-stage: $f is not x86-64"; exit 1 }
  if ([BitConverter]::ToUInt16($bytes, $pe + 24) -ne 0x20b) { Write-Error "release-stage: $f is not PE32+"; exit 1 }
}

function Run-Clean([string]$exe, [string[]]$argv, [string]$homeDir) {
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $exe
  foreach ($a in $argv) { $psi.ArgumentList.Add($a) }
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $psi.Environment.Clear()
  $psi.Environment['SOUNDLOOP_HOME'] = $homeDir
  $psi.Environment['TEMP'] = $homeDir
  $psi.Environment['TMP'] = $homeDir
  $psi.Environment['PATH'] = ''
  $p = [Diagnostics.Process]::Start($psi)
  $stdout = $p.StandardOutput.ReadToEnd()
  $stderr = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  if ($p.ExitCode -ne 0) { Write-Error "release-stage: $exe $($argv -join ' ') failed: $stderr"; exit 1 }
  return $stdout.Trim()
}

$tmpHome = Join-Path ([IO.Path]::GetTempPath()) ("soundloop-stage-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpHome | Out-Null
try {
  $reported = Run-Clean $app @('--version') $tmpHome
  if ($reported -ne "soundloop $version") { Write-Error "release-stage: binary reports '$reported', expected 'soundloop $version'"; exit 1 }
  $reportedInfo = Run-Clean $app @('--build-info') $tmpHome
  $expectedInfo = '{"engine":"blood","toolchain":"' + $bloodVersion + '"}'
  if ($reportedInfo -ne $expectedInfo) { Write-Error "release-stage: --build-info '$reportedInfo', expected '$expectedInfo'"; exit 1 }
  $patchesOut = Run-Clean $app @('patches', '{}') $tmpHome
  if ($patchesOut -notlike '*bowed_string*') { Write-Error "release-stage: built-in patches are not embedded in $app"; exit 1 }
} finally {
  Remove-Item -Recurse -Force -LiteralPath $tmpHome -ErrorAction SilentlyContinue
}

Copy-Item -LiteralPath $app -Destination (Join-Path $stage 'soundloop.exe')
Copy-Item -LiteralPath (Join-Path $bin 'clap-host.exe') -Destination (Join-Path $stage 'clap-host.exe')
Copy-Item -LiteralPath (Join-Path $bin 'vst3-host.exe') -Destination (Join-Path $stage 'vst3-host.exe')
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'docs'), (Join-Path $stage 'examples') | Out-Null
Copy-Item -Recurse -Force (Join-Path $repo 'docs/*') (Join-Path $stage 'docs')
Copy-Item -Recurse -Force (Join-Path $repo 'examples/*') (Join-Path $stage 'examples')
foreach ($f in @('LICENSE', 'THIRD_PARTY.md', 'README.md', 'REFERENCE.md', 'CHANGELOG.md')) {
  if (-not (Test-Path -LiteralPath $f -PathType Leaf) -or (Get-Item -LiteralPath $f).Length -le 0) { Write-Error "release-stage: missing $f"; exit 1 }
  Copy-Item -LiteralPath $f -Destination (Join-Path $stage $f)
}
Copy-Item -Recurse -Force (Join-Path $repo 'skills/soundloop/*') (Join-Path $stage 'skills/soundloop')
foreach ($topic in @('start-and-compose', 'score-first', 'genre-and-arrangement', 'sound-design', 'mix', 'master-and-deliver', 'taste-and-sound-identity', 'subtractive-review')) {
  $p = Join-Path $stage "skills/soundloop/references/$topic.md"
  if (-not (Test-Path -LiteralPath $p -PathType Leaf) -or (Get-Item -LiteralPath $p).Length -le 0) { Write-Error "release-stage: missing skill reference $topic.md"; exit 1 }
}
if (-not (Test-Path -LiteralPath (Join-Path $stage 'skills/soundloop/references/subtract.js') -PathType Leaf)) { throw 'Missing subtract.js' }
foreach ($f in @('blood-LICENSE.txt', 'blood-THIRD-PARTY-NOTICES.md', 'blood-UNICODE-LICENSE.txt', 'psychoscript-LICENSE.txt', 'blood-sound-THIRD-PARTY-NOTICES.md')) {
  $src = Join-Path $repo "tools/notices/$f"
  if (-not (Test-Path -LiteralPath $src -PathType Leaf) -or (Get-Item -LiteralPath $src).Length -le 0) { Write-Error "release-stage: missing notice tools/notices/$f"; exit 1 }
  Copy-Item -LiteralPath $src -Destination (Join-Path $stage "notices/$f")
}

$files = Get-ChildItem -LiteralPath $stage -Recurse -File | ForEach-Object { $_.FullName.Substring($stage.Length + 1).Replace('\', '/') } | Sort-Object -CaseSensitive
$sums = foreach ($rel in $files) {
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $stage $rel)).Hash.ToLowerInvariant()
  "$hash  $rel"
}
$sumsPath = Join-Path $stage 'CHECKSUMS.sha256'
[IO.File]::WriteAllText($sumsPath, (($sums -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
$files = @($files) + @('CHECKSUMS.sha256') | Sort-Object -CaseSensitive

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = Join-Path $out "$name.zip"
if (Test-Path -LiteralPath $archive) { Remove-Item -Force -LiteralPath $archive }
$zip = [IO.Compression.ZipFile]::Open($archive, [IO.Compression.ZipArchiveMode]::Create)
try {
  $stamp = [DateTimeOffset]::new(2020, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
  foreach ($rel in $files) {
    $entry = $zip.CreateEntry("$name/$rel", [IO.Compression.CompressionLevel]::Optimal)
    $entry.LastWriteTime = $stamp
    $stream = $entry.Open()
    try {
      $bytes = [IO.File]::ReadAllBytes((Join-Path $stage $rel))
      $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
  }
} finally { $zip.Dispose() }
$zipHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant()
[IO.File]::WriteAllText((Join-Path $out 'SHA256SUMS.txt'), "$zipHash  $name.zip`n", [Text.UTF8Encoding]::new($false))
