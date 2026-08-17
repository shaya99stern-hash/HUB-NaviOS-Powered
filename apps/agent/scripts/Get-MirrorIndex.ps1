#Requires -Version 5.1
<#
.SYNOPSIS
    Index a mirrored root, reporting relative paths, sizes, and SHA-256 hashes.

.DESCRIPTION
    Hashes are what the sync algorithm actually compares (see resolveMirrorState
    in @hub/shared); mtimes are only a tie-breaker, because clock skew between a
    phone, a desktop, and Postgres is routine.

    Files larger than the storage bucket's per-object limit are listed but not
    hashed and are marked oversize, so the UI can explain why they will never
    upload instead of retrying them forever.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $RootPath,
    [string] $SubPath = '',
    [ValidateRange(1, 16)][int] $MaxDepth = 6,
    [switch] $IncludeHidden,
    [int] $MaxObjectBytes = 52428800
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$scanRoot = if ([string]::IsNullOrWhiteSpace($SubPath)) { $RootPath } else { Join-Path $RootPath $SubPath }

if (-not (Test-Path -LiteralPath $scanRoot)) {
    Write-HubFailure -Message 'Scan path does not exist' -Detail $scanRoot
}

$rootFull = (Resolve-Path -LiteralPath $RootPath).ProviderPath.TrimEnd('\')
$scanFull = (Resolve-Path -LiteralPath $scanRoot).ProviderPath

# Reparse points are skipped rather than followed. A junction pointing at C:\
# would otherwise pull the entire system volume into a folder mirror, and a
# cycle would make the walk non-terminating.
$enumParams = @{
    LiteralPath = $scanFull
    Recurse     = $true
    File        = $true
    Depth       = $MaxDepth
    ErrorAction = 'SilentlyContinue'
}
if ($IncludeHidden) { $enumParams['Force'] = $true }

$files = @(Get-ChildItem @enumParams -ErrorVariable enumErrors)

if ($enumErrors -and $enumErrors.Count -gt 0) {
    $sample = ($enumErrors | Select-Object -First 3 | ForEach-Object { $_.Exception.Message }) -join '; '
    Add-HubWarning "$($enumErrors.Count) path(s) could not be read (permissions or path length): $sample"
}

$entries = @()
$skippedReparse = 0
$oversize = 0
$totalBytes = [int64]0

foreach ($file in $files) {
    # FileAttributes.ReparsePoint == 1024
    if (($file.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        $skippedReparse++
        continue
    }

    $full = $file.FullName
    if (-not $full.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) {
        # Should be unreachable, but a symlinked parent could surface a path
        # outside the root and it must not be indexed as if it belonged.
        Add-HubWarning "Skipped a file resolving outside the root: $full"
        continue
    }

    $relative = $full.Substring($rootFull.Length).TrimStart('\')
    $size = [int64]$file.Length
    $totalBytes += $size

    $hash = $null
    if ($size -le $MaxObjectBytes) {
        $hashResult = Invoke-HubSafe -Label "hashing $relative" -Script {
            (Get-FileHash -LiteralPath $full -Algorithm SHA256 -ErrorAction Stop).Hash
        }
        if ($hashResult) { $hash = ([string]$hashResult).ToLowerInvariant() }
    } else {
        $oversize++
    }

    $entries += [ordered]@{
        path         = $relative -replace '\\', '/'
        sizeBytes    = $size
        sha256       = $hash
        modifiedAt   = ConvertTo-HubTimestamp $file.LastWriteTimeUtc
        oversize     = ($size -gt $MaxObjectBytes)
    }
}

if ($skippedReparse -gt 0) {
    Add-HubWarning "Skipped $skippedReparse reparse point(s); junctions and symlinks are not followed."
}
if ($oversize -gt 0) {
    Add-HubWarning "$oversize file(s) exceed the $([math]::Round($MaxObjectBytes/1MB))MB per-object storage limit and will not sync."
}

Write-HubResult -Payload ([ordered]@{
    rootPath     = $rootFull
    subPath      = $SubPath
    fileCount    = $entries.Count
    totalBytes   = $totalBytes
    oversizeCount = $oversize
    entries      = @($entries)
    capturedAt   = ConvertTo-HubTimestamp
    warnings     = Get-HubWarnings
}) -Depth 6
