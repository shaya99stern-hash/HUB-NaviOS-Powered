#Requires -Version 5.1
<#
.SYNOPSIS
    Report volume capacity and per-disk SMART/reliability data.

.DESCRIPTION
    Reliability counters come from Get-StorageReliabilityCounter, which reads
    the SMART data the driver chooses to surface. Drives behind a USB bridge
    usually expose nothing, and many consumer NVMe drives report a subset. Any
    field that is not available is null.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$volumes = @()
$logical = Get-HubCimSafe -ClassName 'Win32_LogicalDisk' -Filter 'DriveType=3' -Label 'logical disks'
foreach ($disk in @($logical)) {
    if ($null -eq $disk) { continue }
    $size = [int64](Get-HubProp $disk 'Size' 0)
    $free = [int64](Get-HubProp $disk 'FreeSpace' 0)
    $volumes += [ordered]@{
        drive       = [string](Get-HubProp $disk 'DeviceID' '?')
        label       = Get-HubProp $disk 'VolumeName'
        fileSystem  = Get-HubProp $disk 'FileSystem'
        totalBytes  = $size
        freeBytes   = $free
        usedPercent = if ($size -gt 0) { ConvertTo-HubNumber ((1 - ($free / $size)) * 100) 1 } else { $null }
    }
}

$disks = @()
if (Get-Command Get-PhysicalDisk -ErrorAction SilentlyContinue) {
    $physical = Invoke-HubSafe -Label 'physical disks' -Fallback @() -Script { @(Get-PhysicalDisk -ErrorAction Stop) }

    foreach ($pd in $physical) {
        $counters = $null
        if (Get-Command Get-StorageReliabilityCounter -ErrorAction SilentlyContinue) {
            $counters = Invoke-HubSafe -Label "reliability counters for disk $(Get-HubProp $pd 'DeviceId' '?')" -Script {
                $pd | Get-StorageReliabilityCounter -ErrorAction Stop
            }
        }

        $disks += [ordered]@{
            deviceId           = [string](Get-HubProp $pd 'DeviceId' '?')
            friendlyName       = [string](Get-HubProp $pd 'FriendlyName' 'disk')
            serialNumber       = Get-HubProp $pd 'SerialNumber'
            mediaType          = if ($null -ne (Get-HubProp $pd 'MediaType')) { [string](Get-HubProp $pd 'MediaType') } else { $null }
            busType            = if ($null -ne (Get-HubProp $pd 'BusType')) { [string](Get-HubProp $pd 'BusType') } else { $null }
            sizeBytes          = [int64](Get-HubProp $pd 'Size' 0)
            healthStatus       = [string](Get-HubProp $pd 'HealthStatus' 'Unknown')
            operationalStatus  = if ($null -ne (Get-HubProp $pd 'OperationalStatus')) { [string](Get-HubProp $pd 'OperationalStatus') } else { $null }
            wearPercent        = ConvertTo-HubNumber (Get-HubProp $pd 'Wear') 1
            temperatureCelsius = ConvertTo-HubNumber (Get-HubProp $counters 'Temperature') 1
            powerOnHours       = if ($null -ne (Get-HubProp $counters 'PowerOnHours')) { [int](Get-HubProp $counters 'PowerOnHours') } else { $null }
            readErrorsTotal    = if ($null -ne (Get-HubProp $counters 'ReadErrorsTotal')) { [int64](Get-HubProp $counters 'ReadErrorsTotal') } else { $null }
            writeErrorsTotal   = if ($null -ne (Get-HubProp $counters 'WriteErrorsTotal')) { [int64](Get-HubProp $counters 'WriteErrorsTotal') } else { $null }
        }
    }
} else {
    Add-HubWarning 'Storage cmdlets unavailable; volume capacity reported without SMART data.'
}

Write-HubResult -Payload ([ordered]@{
    volumes    = @($volumes)
    disks      = @($disks)
    capturedAt = ConvertTo-HubTimestamp
    warnings   = Get-HubWarnings
})
