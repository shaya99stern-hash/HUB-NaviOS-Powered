#Requires -Version 5.1
<#
.SYNOPSIS
    Enumerate PnP devices with driver, status, and bus information.

.DESCRIPTION
    Doubles as the "hardware handshake" check: devices reporting a non-OK status
    are exactly the ones a bus re-enumeration is meant to fix, so this is the
    natural before/after companion to Reset-UsbBus.ps1.
#>
[CmdletBinding()]
param(
    [switch] $ProblemsOnly
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

if (-not (Get-Command Get-PnpDevice -ErrorAction SilentlyContinue)) {
    Write-HubFailure -Message 'Get-PnpDevice is unavailable on this system'
}

$devices = Invoke-HubSafe -Label 'PnP device enumeration' -Fallback @() -Script {
    @(Get-PnpDevice -ErrorAction Stop | Where-Object { $_.Present })
}

# ConfigManager error codes worth naming. 0 means working; the rest are the
# common failure modes a re-enumeration or driver reinstall addresses.
$problemCodes = @{
    1  = 'Device is not configured correctly'
    3  = 'Driver may be corrupted, or the system is low on resources'
    10 = 'Device cannot start'
    12 = 'Not enough free resources'
    14 = 'Requires a restart to work properly'
    18 = 'Drivers need to be reinstalled'
    22 = 'Device is disabled'
    28 = 'Drivers are not installed'
    31 = 'Windows cannot load the required drivers'
    43 = 'Windows stopped the device because it reported problems'
    45 = 'Device is not connected'
}

$results = @()
$byClass = @{}

foreach ($device in $devices) {
    $status = [string](Get-HubProp $device 'Status' 'Unknown')
    $isProblem = $status -ne 'OK'

    $class = [string](Get-HubProp $device 'Class' 'Unknown')
    if (-not $byClass.ContainsKey($class)) { $byClass[$class] = 0 }
    $byClass[$class]++

    if ($ProblemsOnly -and -not $isProblem) { continue }

    $code = Get-HubProp $device 'ConfigManagerErrorCode'
    $explanation = $null
    if ($null -ne $code -and [int]$code -ne 0) {
        $explanation = if ($problemCodes.ContainsKey([int]$code)) { $problemCodes[[int]$code] } else { "Device manager error code $code" }
    }

    $results += [ordered]@{
        instanceId   = [string](Get-HubProp $device 'InstanceId' '?')
        friendlyName = [string](Get-HubProp $device 'FriendlyName' 'Unnamed device')
        class        = $class
        status       = $status
        service      = Get-HubProp $device 'Service'
        manufacturer = Get-HubProp $device 'Manufacturer'
        errorCode    = if ($null -ne $code) { [int]$code } else { $null }
        problem      = $explanation
    }
}

$classSummary = @()
foreach ($key in ($byClass.Keys | Sort-Object)) {
    $classSummary += [ordered]@{ class = $key; count = $byClass[$key] }
}

$problemDevices = @($results | Where-Object { $_.status -ne 'OK' })

Write-HubResult -Payload ([ordered]@{
    deviceCount    = $devices.Count
    reportedCount  = $results.Count
    problemCount   = $problemDevices.Count
    devices        = @($results)
    classSummary   = @($classSummary)
    capturedAt     = ConvertTo-HubTimestamp
    warnings       = Get-HubWarnings
}) -Depth 6
