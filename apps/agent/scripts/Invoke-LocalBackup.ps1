#Requires -Version 5.1
<#
.SYNOPSIS
    Copy a source tree to a destination tree using robocopy.

.DESCRIPTION
    Paths arrive already resolved and validated by the agent (see resolveRoot in
    apps/agent/src/roots.ts). This script re-checks the relationship between
    them anyway, because the failure modes are severe and cheap to prevent:

      - destination nested inside source produces infinite recursion
      - source nested inside destination combined with -MirrorDeletes deletes
        the source
      - identical paths with -MirrorDeletes empties the directory

    Backups are written as plain readable files. That is the requested
    behaviour, and it means anyone who can read the destination volume can read
    the backup; see docs/SECURITY.md.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $SourcePath,
    [Parameter(Mandatory)][string] $DestPath,
    [switch] $MirrorDeletes,
    [string[]] $ExcludeDirs = @()
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

if (-not (Test-Path -LiteralPath $SourcePath)) {
    Write-HubFailure -Message 'Source path does not exist' -Detail $SourcePath
}

if (-not (Test-Path -LiteralPath $DestPath)) {
    New-Item -ItemType Directory -Path $DestPath -Force | Out-Null
}

# Compare canonical paths: the strings may differ while pointing at the same
# directory through a junction, a mapped drive, or an 8.3 short name.
$srcFull = (Resolve-Path -LiteralPath $SourcePath).ProviderPath.TrimEnd('\')
$dstFull = (Resolve-Path -LiteralPath $DestPath).ProviderPath.TrimEnd('\')

if ($srcFull -eq $dstFull) {
    Write-HubFailure -Message 'Source and destination are the same directory' -Detail $srcFull
}
if ($dstFull.StartsWith($srcFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Write-HubFailure -Message 'Destination is inside the source directory' `
        -Detail 'This would recurse indefinitely as the backup copies itself.'
}
if ($srcFull.StartsWith($dstFull + '\', [StringComparison]::OrdinalIgnoreCase) -and $MirrorDeletes) {
    Write-HubFailure -Message 'Source is inside the destination and mirror deletes are enabled' `
        -Detail 'Robocopy would purge the source as an extra file.'
}

$startedAt = Get-Date

# /E    recurse including empty directories
# /MIR  /E plus purge; only when the caller explicitly opted in
# /R:1  one retry, so an open file does not stall the job for hours
# /NP   no per-file progress, which would flood the captured output
# /BYTES exact byte counts in the summary
$roboArgs = @($srcFull, $dstFull)
if ($MirrorDeletes) { $roboArgs += '/MIR' } else { $roboArgs += '/E' }
$roboArgs += @('/R:1', '/W:1', '/NP', '/NFL', '/NDL', '/NJH', '/BYTES')

foreach ($dir in $ExcludeDirs) {
    if ([string]::IsNullOrWhiteSpace($dir)) { continue }
    $roboArgs += '/XD'
    $roboArgs += $dir
}

# Arguments are passed as an array so the shell never re-parses them; a
# directory name containing a space or quote cannot become another flag.
$output = & robocopy.exe @roboArgs 2>&1
$exitCode = $LASTEXITCODE

$finishedAt = Get-Date

# Robocopy uses a bit field. Bits 0-2 are informational (files copied, extras
# present, mismatches). Bit 3 and above mean real failures, so anything >= 8 is
# an error while 0-7 is success.
$succeeded = $exitCode -lt 8

$summary = ($output | Where-Object { $_ -is [string] -or $_.GetType().Name -eq 'String' }) -join "`n"
if ($summary.Length -gt 8000) { $summary = $summary.Substring($summary.Length - 8000) }

$copied = $null
$failed = $null
$bytes = $null
if ($summary -match 'Files\s*:\s*(\d+)\s+(\d+)') { $copied = [int]$Matches[2] }
if ($summary -match 'Bytes\s*:\s*(\d+)\s+(\d+)') { $bytes = [int64]$Matches[2] }
if ($summary -match 'Files\s*:\s*\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)') { $failed = [int]$Matches[1] }

if (-not $succeeded) {
    Add-HubWarning "Robocopy reported exit code $exitCode, which indicates at least one copy failure."
}

Write-HubResult -Payload ([ordered]@{
    ok               = $succeeded
    sourcePath       = $srcFull
    destinationPath  = $dstFull
    mirrorDeletes    = [bool]$MirrorDeletes
    encrypted        = $false
    excludedDirs     = @($ExcludeDirs)
    robocopyExitCode = $exitCode
    filesCopied      = $copied
    filesFailed      = $failed
    bytesCopied      = $bytes
    startedAt        = ConvertTo-HubTimestamp $startedAt
    finishedAt       = ConvertTo-HubTimestamp $finishedAt
    durationSeconds  = [int]($finishedAt - $startedAt).TotalSeconds
    summary          = $summary
    warnings         = Get-HubWarnings
}) -Depth 6

if (-not $succeeded) { exit 1 }
