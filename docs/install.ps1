<#
.SYNOPSIS
  Install / uninstall the dsh-notice-helper plugin into a DSH profile.

.DESCRIPTION
  The plugin ships from this repo, so install is a junction plus one patch entry:

    1. back up <profile>\package.json and <profile>\cordis.patch.yml (*.bak-<timestamp>)
    2. junction <profile>\node_modules\dsh-notice-helper -> <repo>\packages\dsh-notice-helper
    3. append one `- insert:` block (marked with comments) to cordis.patch.yml

  Nothing else is touched: no registry, no service, no %APPDATA% write, no exe.

.PARAMETER Uninstall
  Remove the junction and the insert block again (backups are kept).

.PARAMETER DryRun
  Print what would change; touch nothing.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File docs\install.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File docs\install.ps1 -DryRun

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File docs\install.ps1 -Uninstall

.NOTES
  Restart DSH after install/uninstall. Then:
    (Invoke-RestMethod http://127.0.0.1:<GUI port>/dsh-notice-helper/status) | ConvertTo-Json -Depth 6
#>
[CmdletBinding()]
param(
  [string]$Profile = "$env:USERPROFILE\.dsh\profiles\desktop",
  [string]$PackagePath,
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# $PSScriptRoot is empty inside the param block on Windows PowerShell 5.1.
if (-not $PackagePath) { $PackagePath = Join-Path $PSScriptRoot '..\packages\dsh-notice-helper' }
$PluginId = 'dsh-notice-helper'
$BeginMarker = "# >>> $PluginId (installed by docs/install.ps1) - delete this block to uninstall"
$EndMarker = "# <<< $PluginId"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Note([string]$Text) { Write-Host "    $Text" -ForegroundColor DarkGray }

function Assert-Path([string]$Path, [string]$What) {
  if (-not (Test-Path -LiteralPath $Path)) { throw "$What not found: $Path" }
}

# --- preflight ---------------------------------------------------------------
$PackagePath = (Resolve-Path -LiteralPath $PackagePath).Path
Assert-Path $Profile 'DSH profile'
Assert-Path (Join-Path $Profile 'cordis.patch.yml') 'profile patch file'
Assert-Path (Join-Path $Profile 'node_modules') 'profile node_modules'
Assert-Path (Join-Path $PackagePath 'cordis.patch.yml') 'package manifest'

$patchFile = Join-Path $Profile 'cordis.patch.yml'
$linkPath = Join-Path (Join-Path $Profile 'node_modules') $PluginId
$entry = @"

$BeginMarker
- insert:
    - id: $PluginId
      name: $PluginId
$EndMarker
"@
# The profile patch file is LF-only; keep the appended block identical in style.
$entry = $entry -replace "`r`n", "`n"

$patchText = [System.IO.File]::ReadAllText($patchFile)
$hasEntry = $patchText.Contains($BeginMarker)
$linkExists = Test-Path -LiteralPath $linkPath

if ($Uninstall) {
  # ---------------------------------------------------------------- uninstall
  Write-Step "uninstall $PluginId from $Profile"
  if ($hasEntry) {
    if ($DryRun) {
      Write-Note "would drop the insert block from cordis.patch.yml"
    } else {
      $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
      Copy-Item -LiteralPath $patchFile -Destination "$patchFile.bak-$stamp"
      Write-Note "backup: $patchFile.bak-$stamp"
      $pattern = "(?s)\r?\n?" + [regex]::Escape($BeginMarker) + ".*?" + [regex]::Escape($EndMarker) + "\r?\n?"
      # Replace with an empty string: the block itself carries its own leading and
      # trailing newline, so the file comes back byte-identical to the backup.
      $newText = [regex]::Replace($patchText, $pattern, "")
      [System.IO.File]::WriteAllText($patchFile, $newText, $Utf8NoBom)
      Write-Note "insert block removed"
    }
  } else {
    Write-Note 'insert block not present, nothing to remove'
  }

  if ($linkExists) {
    if ($DryRun) {
      Write-Note "would remove junction $linkPath"
    } else {
      # rmdir removes the junction itself; it never follows the link.
      $out = cmd /c rmdir "$linkPath" 2>&1
      if ($LASTEXITCODE -ne 0) { throw "rmdir failed ($LASTEXITCODE): $out" }
      Write-Note "junction removed: $linkPath"
    }
  } else {
    Write-Note 'junction not present, nothing to remove'
  }

  Write-Step 'done - restart DSH; it must start normally with the plugin gone'
  return
}

# ------------------------------------------------------------------- install
Write-Step "install $PluginId -> $Profile"

if ($linkExists) {
  $existing = (Get-Item -LiteralPath $linkPath).Target
  Write-Note "junction already exists -> $existing"
  if ($existing -and ($existing | Select-Object -First 1) -ne $PackagePath) {
    throw "node_modules\$PluginId already points elsewhere: $existing (remove it first)"
  }
} else {
  if ($DryRun) {
    Write-Note "would create junction $linkPath -> $PackagePath"
  } else {
    $out = cmd /c mklink /J "$linkPath" "$PackagePath" 2>&1
    if ($LASTEXITCODE -ne 0) { throw "mklink failed ($LASTEXITCODE): $out" }
    Write-Note "junction created: $linkPath -> $PackagePath"
  }
}

# Double-mount guard: the package ships the same insert row in its own
# `dsh.bundle.patch` layer. If the profile already lists it in
# dsh.profile.bundles, boot merges that layer too — appending the manual row as
# well would mount the plugin twice and fail the tree
# ("duplicate prefix route"). Only one of the two channels may be active.
$profilePkgPath = Join-Path $Profile 'package.json'
$inBundles = $false
try {
  $profilePkg = [System.IO.File]::ReadAllText($profilePkgPath) | ConvertFrom-Json
  $bundleList = @($profilePkg.dsh.profile.bundles)
  $inBundles = $bundleList -contains $PluginId
} catch {
  Write-Note "warning: could not read dsh.profile.bundles from package.json ($($_.Exception.Message))"
}

if ($inBundles) {
  Write-Note "profile already lists $PluginId in dsh.profile.bundles - that channel mounts it, so no manual row is added"
} elseif ($hasEntry) {
  Write-Note 'cordis.patch.yml already has the insert block, leaving it alone'
} else {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  # Back up every file we are about to touch, before touching it.
  foreach ($file in @($patchFile, (Join-Path $Profile 'package.json'))) {
    if ($DryRun) {
      Write-Note "would back up $file -> $file.bak-$stamp"
    } else {
      Copy-Item -LiteralPath $file -Destination "$file.bak-$stamp"
      Write-Note "backup: $file.bak-$stamp"
    }
  }
  if ($DryRun) {
    Write-Note 'would append the insert block below to cordis.patch.yml'
    Write-Host $entry
  } else {
    $separator = if ($patchText.EndsWith("`n")) { '' } else { "`n" }
    [System.IO.File]::AppendAllText($patchFile, $separator + $entry + "`n", $Utf8NoBom)
    Write-Note 'insert block appended to cordis.patch.yml'
  }
}

Write-Step 'done'
Write-Note 'next: restart DSH, then check the status route:'
Write-Note '  (Invoke-RestMethod http://127.0.0.1:<GUI port>/dsh-notice-helper/status) | ConvertTo-Json -Depth 6'
Write-Note 'uninstall: powershell -NoProfile -ExecutionPolicy Bypass -File docs\install.ps1 -Uninstall'
