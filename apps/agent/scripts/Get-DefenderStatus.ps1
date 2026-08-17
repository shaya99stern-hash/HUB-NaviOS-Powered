#Requires -Version 5.1
<#
.SYNOPSIS
    Report Microsoft Defender configuration, signature age, and threat history.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

if (-not (Get-Command Get-MpComputerStatus -ErrorAction SilentlyContinue)) {
    Write-HubResult -Payload ([ordered]@{
        available = $false
        reason    = 'Defender cmdlets not present. Expected when a third-party antivirus has replaced Defender.'
        capturedAt = ConvertTo-HubTimestamp
        warnings  = Get-HubWarnings
    })
    return
}

$status = Invoke-HubSafe -Label 'Defender status' -Script { Get-MpComputerStatus -ErrorAction Stop }
if ($null -eq $status) {
    Write-HubFailure -Message 'Defender status query failed' -Detail 'Get-MpComputerStatus returned nothing.'
}

$prefs = Invoke-HubSafe -Label 'Defender preferences' -Script { Get-MpPreference -ErrorAction Stop }

$threats = Invoke-HubSafe -Label 'Defender threat history' -Fallback @() -Script {
    @(Get-MpThreatDetection -ErrorAction Stop | Sort-Object -Property InitialDetectionTime -Descending | Select-Object -First 25)
}

$threatList = @()
foreach ($t in @($threats)) {
    if ($null -eq $t) { continue }
    $detected = Get-HubProp $t 'InitialDetectionTime'
    $threatList += [ordered]@{
        threatId      = if ($null -ne (Get-HubProp $t 'ThreatID')) { [string](Get-HubProp $t 'ThreatID') } else { $null }
        detectedAt    = if ($detected) { ConvertTo-HubTimestamp $detected } else { $null }
        action        = if ($null -ne (Get-HubProp $t 'ActionSuccess')) { [bool](Get-HubProp $t 'ActionSuccess') } else { $null }
        resources     = @(Get-HubProp $t 'Resources' @())
    }
}

# Signature age matters more than the version string: definitions more than a
# few days old mean updates are silently failing.
$sigAgeDays = $null
$sigUpdated = Get-HubProp $status 'AntivirusSignatureLastUpdated'
if ($sigUpdated) {
    $sigAgeDays = [math]::Round(((Get-Date) - $sigUpdated).TotalDays, 1)
}

$exclusionCount = 0
if ($prefs) {
    foreach ($name in @('ExclusionPath', 'ExclusionProcess', 'ExclusionExtension')) {
        $value = Get-HubProp $prefs $name
        if ($value) { $exclusionCount += @($value).Count }
    }
}

Write-HubResult -Payload ([ordered]@{
    available                 = $true
    antivirusEnabled          = [bool](Get-HubProp $status 'AntivirusEnabled' $false)
    realTimeProtectionEnabled = [bool](Get-HubProp $status 'RealTimeProtectionEnabled' $false)
    tamperProtected           = if ($null -ne (Get-HubProp $status 'IsTamperProtected')) { [bool](Get-HubProp $status 'IsTamperProtected') } else { $null }
    signatureVersion          = if ($null -ne (Get-HubProp $status 'AntivirusSignatureVersion')) { [string](Get-HubProp $status 'AntivirusSignatureVersion') } else { $null }
    signatureAgeDays          = $sigAgeDays
    signatureStale            = if ($null -ne $sigAgeDays) { $sigAgeDays -gt 3 } else { $null }
    lastQuickScan             = if (Get-HubProp $status 'QuickScanEndTime') { ConvertTo-HubTimestamp (Get-HubProp $status 'QuickScanEndTime') } else { $null }
    lastFullScan              = if (Get-HubProp $status 'FullScanEndTime') { ConvertTo-HubTimestamp (Get-HubProp $status 'FullScanEndTime') } else { $null }
    # A sudden jump in exclusions is a known malware tactic, so the count is
    # tracked over time even though any single value is unremarkable.
    exclusionCount            = $exclusionCount
    recentThreats             = @($threatList)
    capturedAt                = ConvertTo-HubTimestamp
    warnings                  = Get-HubWarnings
}) -Depth 8
