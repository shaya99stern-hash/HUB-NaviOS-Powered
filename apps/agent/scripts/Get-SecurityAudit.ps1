#Requires -Version 5.1
<#
.SYNOPSIS
    Composite security audit: autoruns, listeners, Defender state, recent installs.

.DESCRIPTION
    Runs the focused audit scripts and correlates their output into a findings
    list.

    On what this is and is not: these are heuristics over ordinary system
    inventory. Unsigned binaries, open ports, and scheduled tasks are all
    normal on a working machine. The findings are ranked prompts for a human to
    look at, and the payload deliberately reports `findings` rather than
    anything shaped like a verdict — an "all clear" from a script that reads
    four registry keys would be actively misleading. Real spyware hides from
    exactly this kind of enumeration.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

Assert-HubElevated -Action 'Security audit'

function Invoke-SubAudit {
    param([Parameter(Mandatory)][string] $ScriptName, [hashtable] $Arguments = @{})

    $path = Join-Path $PSScriptRoot $ScriptName
    if (-not (Test-Path -LiteralPath $path)) {
        Add-HubWarning "$ScriptName not found; that section was skipped."
        return $null
    }

    try {
        $raw = & $path @Arguments
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        Add-HubWarning "$ScriptName failed: $($_.Exception.Message)"
        return $null
    }
}

$autoruns  = Invoke-SubAudit -ScriptName 'Get-AutorunInventory.ps1'
$listeners = Invoke-SubAudit -ScriptName 'Get-NetworkListeners.ps1'
$defender  = Invoke-SubAudit -ScriptName 'Get-DefenderStatus.ps1'

$findings = @()

function Add-Finding {
    param(
        [ValidateSet('info', 'low', 'medium', 'high')][string] $Severity,
        [string] $Title,
        [string] $Detail,
        $Evidence = $null
    )
    $script:findings += [ordered]@{
        severity = $Severity
        title    = $Title
        detail   = $Detail
        evidence = $Evidence
    }
}

# --- Defender ---------------------------------------------------------------

if ($defender -and (Get-HubProp $defender 'available' $false)) {
    if (-not (Get-HubProp $defender 'realTimeProtectionEnabled' $true)) {
        Add-Finding -Severity 'high' -Title 'Real-time protection is off' `
            -Detail 'Defender real-time protection is disabled. Disabling it is a common first step for malware, but it is also something users and installers do deliberately.'
    }
    if ((Get-HubProp $defender 'signatureStale' $false) -eq $true) {
        Add-Finding -Severity 'medium' -Title 'Antivirus definitions are stale' `
            -Detail "Definitions are $(Get-HubProp $defender 'signatureAgeDays' '?') days old. Updates may be failing silently."
    }
    $exclusions = Get-HubProp $defender 'exclusionCount' 0
    if ([int]$exclusions -gt 0) {
        Add-Finding -Severity 'low' -Title "$exclusions Defender exclusion(s) configured" `
            -Detail 'Exclusions are legitimate for build directories and databases. Worth reviewing if you did not add them yourself.'
    }
    $threats = Get-HubProp $defender 'recentThreats' @()
    if (@($threats).Count -gt 0) {
        Add-Finding -Severity 'medium' -Title "$(@($threats).Count) recent Defender detection(s)" `
            -Detail 'Defender logged detections. Check whether each was successfully remediated.' -Evidence (@($threats) | Select-Object -First 5)
    }
} else {
    Add-Finding -Severity 'info' -Title 'Defender status unavailable' `
        -Detail 'Expected if a third-party antivirus replaced Defender.'
}

# --- Listeners --------------------------------------------------------------

if ($listeners) {
    $userWritable = Get-HubProp $listeners 'userWritableCount' 0
    if ([int]$userWritable -gt 0) {
        $suspects = @(Get-HubProp $listeners 'listeners' @() | Where-Object { $_.inUserWritablePath })
        Add-Finding -Severity 'medium' -Title "$userWritable listening process(es) run from a user-writable path" `
            -Detail 'Persistence commonly lives in AppData or Temp because those need no elevation to write. Chat apps and dev tools legitimately do this too.' `
            -Evidence (@($suspects) | Select-Object -First 5)
    }

    $unsigned = Get-HubProp $listeners 'unsignedCount' 0
    if ([int]$unsigned -gt 0) {
        Add-Finding -Severity 'low' -Title "$unsigned listening process(es) without a valid signature" `
            -Detail 'Unsigned binaries are common in open-source and internally built software. Review any you do not recognise.'
    }
}

# --- Autoruns ---------------------------------------------------------------

if ($autoruns) {
    $totals = Get-HubProp $autoruns 'totals'
    $unquoted = Get-HubProp $totals 'unquotedPaths' 0
    if ([int]$unquoted -gt 0) {
        $risky = @(Get-HubProp $autoruns 'autoServices' @() | Where-Object { $_.unquotedPathRisk })
        Add-Finding -Severity 'medium' -Title "$unquoted service(s) with an unquoted binary path" `
            -Detail 'An unquoted service path containing spaces can let a local user place an executable that runs as SYSTEM. This is a configuration weakness rather than evidence of compromise.' `
            -Evidence (@($risky) | Select-Object -First 5)
    }

    # Anything writing itself into a Run key from Temp is worth a closer look.
    $runEntries = @(Get-HubProp $autoruns 'registryRunKeys' @())
    $tempAutoruns = @($runEntries | Where-Object {
        $_.command -match '\\Temp\\|\\AppData\\Local\\Temp\\'
    })
    if ($tempAutoruns.Count -gt 0) {
        Add-Finding -Severity 'high' -Title "$($tempAutoruns.Count) autorun entry pointing into a temp directory" `
            -Detail 'Legitimate software installs to Program Files or AppData, not Temp. An autorun launching from Temp is unusual and worth investigating.' `
            -Evidence ($tempAutoruns | Select-Object -First 5)
    }
}

# --- Recently installed software -------------------------------------------

$recentInstalls = @()
$uninstallKeys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)

foreach ($key in $uninstallKeys) {
    $entries = Invoke-HubSafe -Label "uninstall registry $key" -Fallback @() -Script {
        @(Get-ItemProperty -Path $key -ErrorAction Stop)
    }
    foreach ($entry in $entries) {
        $name = Get-HubProp $entry 'DisplayName'
        $installDate = Get-HubProp $entry 'InstallDate'
        if (-not $name -or -not $installDate) { continue }

        # InstallDate is yyyyMMdd.
        $parsed = $null
        if ([string]$installDate -match '^\d{8}$') {
            $parsed = [datetime]::ParseExact([string]$installDate, 'yyyyMMdd', $null)
        }
        if ($null -eq $parsed) { continue }
        if ($parsed -lt (Get-Date).AddDays(-30)) { continue }

        $recentInstalls += [ordered]@{
            name        = [string]$name
            publisher   = Get-HubProp $entry 'Publisher'
            version     = Get-HubProp $entry 'DisplayVersion'
            installedAt = ConvertTo-HubTimestamp $parsed
        }
    }
}

if ($recentInstalls.Count -gt 0) {
    Add-Finding -Severity 'info' -Title "$($recentInstalls.Count) program(s) installed in the last 30 days" `
        -Detail 'Listed so an unexpected install is easy to spot.' -Evidence (@($recentInstalls) | Select-Object -First 10)
}

$severityRank = @{ 'high' = 3; 'medium' = 2; 'low' = 1; 'info' = 0 }
$sorted = @($findings | Sort-Object -Property @{ Expression = { $severityRank[$_.severity] }; Descending = $true })

Write-HubResult -Payload ([ordered]@{
    findings       = $sorted
    findingCounts  = [ordered]@{
        high   = @($findings | Where-Object { $_.severity -eq 'high' }).Count
        medium = @($findings | Where-Object { $_.severity -eq 'medium' }).Count
        low    = @($findings | Where-Object { $_.severity -eq 'low' }).Count
        info   = @($findings | Where-Object { $_.severity -eq 'info' }).Count
    }
    sections       = [ordered]@{
        autoruns  = if ($autoruns) { Get-HubProp $autoruns 'totals' } else { $null }
        listeners = if ($listeners) { Get-HubProp $listeners 'listenerCount' } else { $null }
        defender  = if ($defender) { Get-HubProp $defender 'available' } else { $false }
    }
    recentInstalls = @($recentInstalls)
    scopeNote      = 'Heuristics over standard system inventory. No findings here does not mean the system is clean: software that actively hides will not appear in these enumerations.'
    capturedAt     = ConvertTo-HubTimestamp
    warnings       = Get-HubWarnings
}) -Depth 10
