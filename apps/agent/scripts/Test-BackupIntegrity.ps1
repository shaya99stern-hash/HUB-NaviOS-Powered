#Requires -Version 5.1
<#
.SYNOPSIS
    Hash-compare a random sample of backed-up files against their sources.

.DESCRIPTION
    A backup that has never been read back is a guess. Robocopy reporting
    success means it believes it wrote the bytes, not that they are still
    readable — bit rot, a failing destination drive, and a truncated copy all
    look like success in the job log.

    Sampling rather than full verification keeps this usable on large trees; the
    sample is random per run, so repeated runs cover progressively more of the
    set.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $SourcePath,
    [Parameter(Mandatory)][string] $DestPath,
    [ValidateRange(1, 5000)][int] $SampleSize = 250
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

foreach ($path in @($SourcePath, $DestPath)) {
    if (-not (Test-Path -LiteralPath $path)) {
        Write-HubFailure -Message 'Path does not exist' -Detail $path
    }
}

$srcFull = (Resolve-Path -LiteralPath $SourcePath).ProviderPath.TrimEnd('\')
$dstFull = (Resolve-Path -LiteralPath $DestPath).ProviderPath.TrimEnd('\')

$sourceFiles = @(Get-ChildItem -LiteralPath $srcFull -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0 })

if ($sourceFiles.Count -eq 0) {
    Write-HubResult -Payload ([ordered]@{
        ok          = $true
        checked     = 0
        note        = 'Source tree contains no files to verify.'
        capturedAt  = ConvertTo-HubTimestamp
        warnings    = Get-HubWarnings
    })
    return
}

$sample = @($sourceFiles | Get-Random -Count ([math]::Min($SampleSize, $sourceFiles.Count)))

$mismatches = @()
$missing = @()
$verified = 0

foreach ($file in $sample) {
    $relative = $file.FullName.Substring($srcFull.Length).TrimStart('\')
    $counterpart = Join-Path $dstFull $relative

    if (-not (Test-Path -LiteralPath $counterpart)) {
        $missing += [ordered]@{ path = ($relative -replace '\\', '/'); reason = 'not present in destination' }
        continue
    }

    $srcHash = Invoke-HubSafe -Label "hashing source $relative" -Script {
        (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256 -ErrorAction Stop).Hash
    }
    $dstHash = Invoke-HubSafe -Label "hashing destination $relative" -Script {
        (Get-FileHash -LiteralPath $counterpart -Algorithm SHA256 -ErrorAction Stop).Hash
    }

    if ($null -eq $srcHash -or $null -eq $dstHash) {
        $missing += [ordered]@{ path = ($relative -replace '\\', '/'); reason = 'unreadable during verification' }
        continue
    }

    if ($srcHash -ne $dstHash) {
        # A source edited after the backup ran is expected drift, not corruption.
        $srcTime = $file.LastWriteTimeUtc
        $dstTime = (Get-Item -LiteralPath $counterpart).LastWriteTimeUtc
        $mismatches += [ordered]@{
            path            = ($relative -replace '\\', '/')
            sourceModified  = ConvertTo-HubTimestamp $srcTime
            destModified    = ConvertTo-HubTimestamp $dstTime
            likelyStaleCopy = $srcTime -gt $dstTime
        }
    } else {
        $verified++
    }
}

$corrupt = @($mismatches | Where-Object { -not $_.likelyStaleCopy })

Write-HubResult -Payload ([ordered]@{
    ok               = ($missing.Count -eq 0 -and $corrupt.Count -eq 0)
    sourceFileCount  = $sourceFiles.Count
    sampled          = $sample.Count
    verified         = $verified
    missingCount     = $missing.Count
    mismatchCount    = $mismatches.Count
    likelyCorrupt    = $corrupt.Count
    missing          = @($missing | Select-Object -First 100)
    mismatches       = @($mismatches | Select-Object -First 100)
    note             = 'Mismatches where the source is newer than the copy are ordinary drift since the last backup. Mismatches where the copy is newer or the same age suggest corruption.'
    capturedAt       = ConvertTo-HubTimestamp
    warnings         = Get-HubWarnings
}) -Depth 6
