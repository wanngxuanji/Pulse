<#
.SYNOPSIS
    Deploys the built Pulse After Effects CEP extension bundle on Windows 11.

.DESCRIPTION
    Copies (or symlinks with -Symlink) apps\pulse-ae\cep-plugin\dist\cep\ into
    %APPDATA%\Adobe\CEP\extensions\com.pulse.ae. Optionally enables Adobe CEP
    PlayerDebugMode ("1") under HKCU:\Software\Adobe\CSXS.11 and CSXS.12 when
    -EnableDebugMode is explicitly passed.

.PARAMETER Symlink
    Create a directory symbolic link instead of copying files. Requires
    Windows Developer Mode or an elevated PowerShell prompt.

.PARAMETER EnableDebugMode
    Set PlayerDebugMode = "1" (REG_SZ) under HKCU:\Software\Adobe\CSXS.11 and
    HKCU:\Software\Adobe\CSXS.12 so unsigned local CEP panels can load.
#>
[CmdletBinding()]
param(
    [switch]$Symlink,
    [switch]$EnableDebugMode
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($env:APPDATA)) {
    throw "APPDATA environment variable is not set."
}

$scriptDir = $PSScriptRoot
$pulseAeDir = Split-Path -Parent $scriptDir
$sourceDir = Join-Path $pulseAeDir "cep-plugin\dist\cep"
$manifestPath = Join-Path $sourceDir "CSXS\manifest.xml"

if (-not (Test-Path -LiteralPath $sourceDir -PathType Container)) {
    throw "Built CEP bundle not found at '$sourceDir'. Run 'pnpm build' from the repository root first."
}
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "CEP manifest missing at '$manifestPath'. Run 'pnpm build' from the repository root first."
}

$extensionsRoot = Join-Path $env:APPDATA "Adobe\CEP\extensions"
$destDir = Join-Path $extensionsRoot "com.pulse.ae"

if (-not (Test-Path -LiteralPath $extensionsRoot -PathType Container)) {
    New-Item -ItemType Directory -Path $extensionsRoot -Force | Out-Null
}

if (Test-Path -LiteralPath $destDir) {
    $existing = Get-Item -LiteralPath $destDir -Force
    $isReparsePoint = ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
    if ($isReparsePoint) {
        [System.IO.Directory]::Delete($destDir, $false)
    } else {
        Remove-Item -LiteralPath $destDir -Recurse -Force
    }
}

if ($Symlink) {
    try {
        New-Item -ItemType SymbolicLink -Path $destDir -Target $sourceDir -ErrorAction Stop | Out-Null
        Write-Host "Symlinked '$destDir' -> '$sourceDir'"
    } catch {
        throw "Failed to create symbolic link '$destDir' -> '$sourceDir'. Enable Windows Developer Mode, run PowerShell as Administrator, or re-run without -Symlink. Details: $($_.Exception.Message)"
    }
} else {
    New-Item -ItemType Directory -Path $destDir -Force | Out-Null
    Copy-Item -Path (Join-Path $sourceDir "*") -Destination $destDir -Recurse -Force
    Write-Host "Copied '$sourceDir' -> '$destDir'"
}

if ($EnableDebugMode) {
    $csxsKeys = @(
        "HKCU:\Software\Adobe\CSXS.11",
        "HKCU:\Software\Adobe\CSXS.12"
    )
    foreach ($keyPath in $csxsKeys) {
        if (-not (Test-Path -LiteralPath $keyPath)) {
            New-Item -Path $keyPath -Force | Out-Null
        }
        New-ItemProperty -Path $keyPath -Name "PlayerDebugMode" -PropertyType String -Value "1" -Force | Out-Null
        Write-Host "Set $keyPath\PlayerDebugMode = `"1`" (REG_SZ)"
    }
}

Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Restart Adobe After Effects 2025 if it is already running."
Write-Host "  2. In After Effects 2025, enable Edit > Preferences > Scripting & Expressions > Allow Scripts to Write Files and Access Network."
Write-Host "  3. Open Window > Extensions > Pulse $([char]0x2014) After Effects."
