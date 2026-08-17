#Requires -Version 5.1
<#
.SYNOPSIS
    Read ACPI thermal zones and report proximity to trip points.

.DESCRIPTION
    MSAcpi_ThermalZoneTemperature is the only temperature source Windows
    exposes without a kernel driver. Coverage is genuinely poor: most desktop
    motherboards implement no readable zone at all, and laptops often expose one
    aggregate zone rather than per-core sensors. Tools like HWiNFO read sensor
    chips directly over SMBus using a signed driver, which is outside what this
    agent does.

    Where no zone is readable this reports `supported = false` rather than
    inventing a number.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$zones = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'MSAcpi_ThermalZoneTemperature' -Label 'ACPI thermal zones'

$readings = @()
foreach ($zone in @($zones)) {
    if ($null -eq $zone) { continue }
    $raw = Get-HubProp $zone 'CurrentTemperature'
    if ($null -eq $raw) { continue }

    $celsius = ([double]$raw / 10.0) - 273.15
    if ($celsius -lt -50 -or $celsius -gt 150) {
        Add-HubWarning "Discarded implausible reading from $(Get-HubProp $zone 'InstanceName' 'zone'): $([math]::Round($celsius,1))C"
        continue
    }

    $critRaw = Get-HubProp $zone 'CriticalTripPoint'
    $critical = if ($null -ne $critRaw) { ([double]$critRaw / 10.0) - 273.15 } else { $null }
    if ($null -ne $critical -and ($critical -lt 0 -or $critical -gt 200)) { $critical = $null }

    $activeRaw = Get-HubProp $zone 'ActiveTripPoint'
    $active = if ($null -ne $activeRaw) { ([double]$activeRaw / 10.0) - 273.15 } else { $null }
    if ($null -ne $active -and ($active -lt 0 -or $active -gt 200)) { $active = $null }

    $headroom = if ($null -ne $critical) { $critical - $celsius } else { $null }

    $readings += [ordered]@{
        zone              = [string](Get-HubProp $zone 'InstanceName' 'thermal zone')
        celsius           = ConvertTo-HubNumber $celsius 1
        criticalCelsius   = ConvertTo-HubNumber $critical 1
        activeTripCelsius = ConvertTo-HubNumber $active 1
        headroomCelsius   = ConvertTo-HubNumber $headroom 1
    }
}

if ($readings.Count -eq 0) {
    Add-HubWarning 'No readable ACPI thermal zone on this system.'
    Write-HubResult -Payload ([ordered]@{
        supported    = $false
        readings     = @()
        maxCelsius   = $null
        nearCritical = $false
        capturedAt   = ConvertTo-HubTimestamp
        warnings     = Get-HubWarnings
    })
    return
}

$maxTemp = ($readings | ForEach-Object { $_.celsius } | Measure-Object -Maximum).Maximum
$nearCritical = $false
foreach ($r in $readings) {
    if ($null -ne $r.headroomCelsius -and $r.headroomCelsius -le 5) { $nearCritical = $true }
}

Write-HubResult -Payload ([ordered]@{
    supported    = $true
    readings     = @($readings)
    maxCelsius   = ConvertTo-HubNumber $maxTemp 1
    nearCritical = $nearCritical
    capturedAt   = ConvertTo-HubTimestamp
    warnings     = Get-HubWarnings
})
