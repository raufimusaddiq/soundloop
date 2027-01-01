#!/usr/bin/env pwsh
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$mode = @()
if ($args.Count -gt 0) {
  if ($args[0] -eq '--dev') { $mode = @('--dev') }
  elseif ($args[0] -in @('-h', '--help')) { 'Usage: tools/build-blood.ps1 [--dev]'; exit 0 }
  else { Write-Error 'Usage: tools/build-blood.ps1 [--dev]'; exit 1 }
}
if (-not (Test-Path 'blood/pkg/audio') -or -not (Test-Path 'blood/pkg/sounds/verify/package.blood')) { Write-Error 'run tools/blood-deps --fetch first'; exit 1 }
$out = Join-Path $PWD 'artifacts'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$stage = Join-Path $out ("build." + [guid]::NewGuid().ToString('N').Substring(0, 8))
$hostwork = Join-Path $out ("hosts." + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $stage, (Join-Path $hostwork 'blood') | Out-Null
try {
  Push-Location blood
  try {
    & blood build application.main @mode -o (Join-Path $stage 'soundloop.exe')
    if ($LASTEXITCODE -ne 0) { throw 'build application.main failed' }
  } finally { Pop-Location }
  Copy-Item -Recurse blood/claphost, blood/vsthost (Join-Path $hostwork 'blood')
  $version = [regex]::Match((Get-Content -Raw 'blood/workspace.blood'), '(?m)^\s*toolchain: "([^"]*)"').Groups[1].Value
  if (-not $version) { throw 'Cannot read the pinned Blood version' }
  Set-Content -NoNewline -Path (Join-Path $hostwork 'blood/workspace.blood') -Value ('Workspace { toolchain: "' + $version + '", members: ["claphost", "vsthost"] }')
  Push-Location (Join-Path $hostwork 'blood')
  try {
    & blood build claphost @mode -o (Join-Path $stage 'clap-host.exe')
    if ($LASTEXITCODE -ne 0) { throw 'build claphost failed' }
    & blood build vsthost @mode -o (Join-Path $stage 'vst3-host.exe')
    if ($LASTEXITCODE -ne 0) { throw 'build vsthost failed' }
  } finally { Pop-Location }
  & (Join-Path $stage 'soundloop.exe') version --json
  if ($LASTEXITCODE -ne 0) { throw 'version --json failed' }
  Move-Item -Force (Join-Path $stage 'soundloop.exe') (Join-Path $out 'soundloop-blood.exe')
  Move-Item -Force (Join-Path $stage 'clap-host.exe') (Join-Path $out 'clap-host.exe')
  Move-Item -Force (Join-Path $stage 'vst3-host.exe') (Join-Path $out 'vst3-host.exe')
} finally {
  Remove-Item -Recurse -Force $stage, $hostwork -ErrorAction SilentlyContinue
}
