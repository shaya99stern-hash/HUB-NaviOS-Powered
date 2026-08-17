#Requires -Version 5.1
<#
.SYNOPSIS
    Report battery design capacity, full-charge capacity, wear, and cycle count.

.DESCRIPTION
    Capacity figures come from ACPI via root/wmi. Several vendors ship firmware
    that under-reports cycle count or omits it entirely; where a value is
    missing this returns null and says why, because a battery report that
    silently shows 0 cycles on a four-year-old laptop is worse than no report.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$battery = Get-HubCimSafe -ClassName 'Win32_Battery' -Label 'battery'
if (-not $battery -or $battery.Count -eq 0) {
    Write-HubResult -Payload ([ordered]@{
        present  = $false
        reason   = 'No battery detected. This is expected on a desktop.'
        warnings = Get-HubWarnings
    })
    return
}

$b = $battery[0]

$static = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'BatteryStaticData' -Label 'battery static data'
$full   = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'BatteryFullChargedCapacity' -Label 'battery full charge capacity'
$status = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'BatteryStatus' -Label 'battery status'

$designMwh = if ($static -and $static.Count -gt 0) { Get-HubProp $static[0] 'DesignedCapacity' } else { $null }
$fullMwh   = if ($full -and $full.Count -gt 0) { Get-HubProp $full[0] 'FullChargedCapacity' } else { $null }
$cycles    = if ($static -and $static.Count -gt 0) { Get-HubProp $static[0] 'CycleCount' } else { $null }
$chemistry = if ($static -and $static.Count -gt 0) { Get-HubProp $static[0] 'Chemistry' } else { $null }

$wear = $null
$wearNote = $null
if ($null -ne $designMwh -and $null -ne $fullMwh -and [double]$designMwh -gt 0) {
    $raw = (1 - ([double]$fullMwh / [double]$designMwh)) * 100
    if ($raw -lt 0) {
        $wearNote = 'Firmware reports full-charge capacity above design capacity; wear clamped to 0.'
        $raw = 0
    }
    $wear = [math]::Min(100, $raw)
} else {
    $wearNote = 'Design or full-charge capacity not exposed by this firmware, so wear cannot be computed.'
}

if ($null -eq $cycles -or [int]$cycles -eq 0) {
    Add-HubWarning 'Cycle count not reported by firmware (common on many OEM batteries); treat a 0 here as "unknown", not "unused".'
    $cycles = $null
}

$chargeRate = $null
if ($status -and $status.Count -gt 0) {
    $rate = Get-HubProp $status[0] 'ChargeRate'
    $discharge = Get-HubProp $status[0] 'DischargeRate'
    if ($null -ne $rate -and [int]$rate -ne 0) { $chargeRate = [int]$rate }
    elseif ($null -ne $discharge -and [int]$discharge -ne 0) { $chargeRate = -[int]$discharge }
}

$batteryStatus = Get-HubProp $b 'BatteryStatus'
$runtime = Get-HubProp $b 'EstimatedRunTime'
if ($null -ne $runtime -and [int]$runtime -ge 71582788) { $runtime = $null }

Write-HubResult -Payload ([ordered]@{
    present                 = $true
    name                    = [string](Get-HubProp $b 'Name' 'Battery')
    deviceId                = Get-HubProp $b 'DeviceID'
    chemistry               = if ($null -ne $chemistry) { [int]$chemistry } else { $null }
    chargePercent           = ConvertTo-HubNumber (Get-HubProp $b 'EstimatedChargeRemaining') 0
    charging                = if ($null -ne $batteryStatus) { [int]$batteryStatus -ne 1 } else { $null }
    designCapacityMwh       = ConvertTo-HubNumber $designMwh 0
    fullChargeCapacityMwh   = ConvertTo-HubNumber $fullMwh 0
    wearPercent             = ConvertTo-HubNumber $wear 1
    wearNote                = $wearNote
    cycleCount              = $cycles
    chargeRateMw            = $chargeRate
    estimatedRuntimeMinutes = if ($null -ne $runtime) { [int]$runtime } else { $null }
    capturedAt              = ConvertTo-HubTimestamp
    warnings                = Get-HubWarnings
})
