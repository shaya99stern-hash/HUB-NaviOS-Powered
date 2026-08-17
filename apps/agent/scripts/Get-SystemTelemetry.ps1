#Requires -Version 5.1
<#
.SYNOPSIS
    Capture a full system telemetry snapshot as JSON.

.DESCRIPTION
    Emits one object matching telemetrySnapshotSchema in @hub/shared.

    Every section degrades independently. A machine with no battery, no
    readable thermal zone, and SMART hidden behind a USB bridge still produces
    a valid snapshot — those sections come back null with an explanation in
    collectionWarnings, rather than the whole capture failing or, worse,
    reporting zeroes that look like real measurements.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

# ---------------------------------------------------------------------------
# Host
# ---------------------------------------------------------------------------

$os = Get-HubCimSafe -ClassName 'Win32_OperatingSystem' -Label 'operating system info'
$cs = Get-HubCimSafe -ClassName 'Win32_ComputerSystem' -Label 'computer system info'

$osRow = if ($os) { $os[0] } else { $null }
$csRow = if ($cs) { $cs[0] } else { $null }

$uptimeSeconds = 0
$lastBoot = Get-HubProp $osRow 'LastBootUpTime'
if ($lastBoot) {
    $uptimeSeconds = [math]::Max(0, [int]((Get-Date) - $lastBoot).TotalSeconds)
}

$hostInfo = [ordered]@{
    hostname      = $env:COMPUTERNAME
    os            = [string](Get-HubProp $osRow 'Caption' 'Windows')
    osVersion     = [string](Get-HubProp $osRow 'Version' '0.0')
    architecture  = [string](Get-HubProp $osRow 'OSArchitecture' $env:PROCESSOR_ARCHITECTURE)
    manufacturer  = Get-HubProp $csRow 'Manufacturer'
    model         = Get-HubProp $csRow 'Model'
    uptimeSeconds = $uptimeSeconds
}

# ---------------------------------------------------------------------------
# CPU
# ---------------------------------------------------------------------------

$cpu = Get-HubCimSafe -ClassName 'Win32_Processor' -Label 'processor info'
$cpuRow = if ($cpu) { $cpu[0] } else { $null }

# Win32_PerfFormattedData is used instead of Get-Counter because counter set
# names are localised — '\Processor(_Total)\% Processor Time' does not resolve
# on a German or Japanese Windows, while the CIM class is invariant.
$loadPercent = 0.0
$perf = Get-HubCimSafe -ClassName 'Win32_PerfFormattedData_PerfOS_Processor' `
    -Filter "Name='_Total'" -Label 'processor performance counters'
if ($perf -and $perf.Count -gt 0) {
    $idle = Get-HubProp $perf[0] 'PercentIdleTime'
    $busy = Get-HubProp $perf[0] 'PercentProcessorTime'
    if ($null -ne $busy) {
        $loadPercent = [double] $busy
    } elseif ($null -ne $idle) {
        $loadPercent = 100.0 - [double] $idle
    }
} else {
    # LoadPercentage is a coarser instantaneous sample, but it is always there.
    $fallback = Get-HubProp $cpuRow 'LoadPercentage'
    if ($null -ne $fallback) { $loadPercent = [double] $fallback }
    else { Add-HubWarning 'CPU load could not be sampled; reporting 0' }
}
$loadPercent = [math]::Min(100, [math]::Max(0, $loadPercent))

$currentClock = Get-HubProp $cpuRow 'CurrentClockSpeed'
$maxClock     = Get-HubProp $cpuRow 'MaxClockSpeed'

# Windows exposes no direct "am I being throttled" flag to userland. The usable
# proxy: the package is loaded yet clocking well below its rated maximum. This
# is a hint worth surfacing, not a measurement, and it is named accordingly.
$throttlingSuspected = $false
if ($null -ne $currentClock -and $null -ne $maxClock -and [double]$maxClock -gt 0) {
    $ratio = [double]$currentClock / [double]$maxClock
    $throttlingSuspected = ($ratio -lt 0.75) -and ($loadPercent -gt 50)
}

$cpuInfo = [ordered]@{
    model               = [string](Get-HubProp $cpuRow 'Name' 'Unknown processor')
    physicalCores       = [int](Get-HubProp $cpuRow 'NumberOfCores' 0)
    logicalCores        = [int](Get-HubProp $cpuRow 'NumberOfLogicalProcessors' ([Environment]::ProcessorCount))
    loadPercent         = ConvertTo-HubNumber $loadPercent 1
    clockMhz            = ConvertTo-HubNumber $currentClock 0
    maxClockMhz         = ConvertTo-HubNumber $maxClock 0
    throttlingSuspected = $throttlingSuspected
}

# ---------------------------------------------------------------------------
# Memory
# ---------------------------------------------------------------------------

$totalKb = Get-HubProp $osRow 'TotalVisibleMemorySize' 0
$freeKb  = Get-HubProp $osRow 'FreePhysicalMemory' 0
$totalBytes = [int64]$totalKb * 1024
$availBytes = [int64]$freeKb * 1024
$usedPercent = if ($totalBytes -gt 0) { (1 - ($availBytes / $totalBytes)) * 100 } else { 0 }

$committedBytes = $null
$committedKb = Get-HubProp $osRow 'TotalVirtualMemorySize'
$freeVirtualKb = Get-HubProp $osRow 'FreeVirtualMemory'
if ($null -ne $committedKb -and $null -ne $freeVirtualKb) {
    $committedBytes = ([int64]$committedKb - [int64]$freeVirtualKb) * 1024
}

$memoryInfo = [ordered]@{
    totalBytes     = $totalBytes
    availableBytes = $availBytes
    usedPercent    = ConvertTo-HubNumber ([math]::Min(100, [math]::Max(0, $usedPercent))) 1
    committedBytes = $committedBytes
}

# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------

$volumes = @()

# Physical disk health is a separate class from logical volumes and is not
# always available, so it is looked up once and joined in opportunistically.
$physical = $null
if (Get-Command Get-PhysicalDisk -ErrorAction SilentlyContinue) {
    $physical = Invoke-HubSafe -Label 'physical disk health' -Script { @(Get-PhysicalDisk -ErrorAction Stop) }
}

$logical = Get-HubCimSafe -ClassName 'Win32_LogicalDisk' -Filter 'DriveType=3' -Label 'logical disks'
foreach ($disk in @($logical)) {
    if ($null -eq $disk) { continue }
    $size = [int64](Get-HubProp $disk 'Size' 0)
    $free = [int64](Get-HubProp $disk 'FreeSpace' 0)
    $used = if ($size -gt 0) { (1 - ($free / $size)) * 100 } else { 0 }

    $health = 'Unknown'
    $mediaType = $null
    $wear = $null
    if ($physical -and $physical.Count -gt 0) {
        # Win32_LogicalDisk carries no link to a physical disk, so with a single
        # drive the mapping is unambiguous and with several it is not attempted
        # rather than guessed.
        if ($physical.Count -eq 1) {
            $health = [string](Get-HubProp $physical[0] 'HealthStatus' 'Unknown')
            $mediaType = Get-HubProp $physical[0] 'MediaType'
            $wear = Get-HubProp $physical[0] 'Wear'
        }
    }

    if ($health -notin @('Healthy', 'Warning', 'Unhealthy', 'Unknown')) { $health = 'Unknown' }

    $volumes += [ordered]@{
        drive              = [string](Get-HubProp $disk 'DeviceID' '?')
        label              = Get-HubProp $disk 'VolumeName'
        fileSystem         = Get-HubProp $disk 'FileSystem'
        totalBytes         = $size
        freeBytes          = $free
        usedPercent        = ConvertTo-HubNumber ([math]::Min(100, [math]::Max(0, $used))) 1
        healthStatus       = $health
        mediaType          = if ($null -ne $mediaType) { [string]$mediaType } else { $null }
        temperatureCelsius = $null
        wearPercent        = ConvertTo-HubNumber $wear 1
    }
}

# ---------------------------------------------------------------------------
# Battery
# ---------------------------------------------------------------------------

$batteryInfo = $null
$battery = Get-HubCimSafe -ClassName 'Win32_Battery' -Label 'battery'
if ($battery -and $battery.Count -gt 0) {
    $b = $battery[0]

    $designMwh = $null
    $fullMwh = $null
    $cycles = $null

    # Design and full-charge capacity live in root/wmi, not root/cimv2, and the
    # classes are unimplemented on plenty of machines.
    $staticData = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'BatteryStaticData' -Label 'battery static data'
    if ($staticData -and $staticData.Count -gt 0) {
        $designMwh = Get-HubProp $staticData[0] 'DesignedCapacity'
        $cycles = Get-HubProp $staticData[0] 'CycleCount'
    }

    $fullData = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'BatteryFullChargedCapacity' -Label 'battery full charge capacity'
    if ($fullData -and $fullData.Count -gt 0) {
        $fullMwh = Get-HubProp $fullData[0] 'FullChargedCapacity'
    }

    # Wear is only meaningful with both capacities. Firmware sometimes reports a
    # full-charge capacity above design, which would give a negative wear
    # figure; that is clamped and flagged rather than shown as-is.
    $wearPercent = $null
    if ($null -ne $designMwh -and $null -ne $fullMwh -and [double]$designMwh -gt 0) {
        $raw = (1 - ([double]$fullMwh / [double]$designMwh)) * 100
        if ($raw -lt 0) {
            Add-HubWarning 'Battery firmware reports full-charge capacity above design capacity; wear clamped to 0'
            $raw = 0
        }
        $wearPercent = [math]::Min(100, $raw)
    } else {
        Add-HubWarning 'Battery wear unavailable: firmware did not expose design or full-charge capacity'
    }

    $runtimeMinutes = Get-HubProp $b 'EstimatedRunTime'
    # 71582788 is the documented sentinel for "unknown / on AC power".
    if ($null -ne $runtimeMinutes -and [int]$runtimeMinutes -ge 71582788) { $runtimeMinutes = $null }

    # BatteryStatus 2 = on AC. 1 = discharging.
    $status = Get-HubProp $b 'BatteryStatus'
    $charging = if ($null -ne $status) { [int]$status -ne 1 } else { $null }

    $batteryInfo = [ordered]@{
        present                  = $true
        chargePercent            = ConvertTo-HubNumber (Get-HubProp $b 'EstimatedChargeRemaining') 0
        charging                 = $charging
        designCapacityMwh        = ConvertTo-HubNumber $designMwh 0
        fullChargeCapacityMwh    = ConvertTo-HubNumber $fullMwh 0
        wearPercent              = ConvertTo-HubNumber $wearPercent 1
        cycleCount               = if ($null -ne $cycles) { [int]$cycles } else { $null }
        estimatedRuntimeMinutes  = if ($null -ne $runtimeMinutes) { [int]$runtimeMinutes } else { $null }
    }
}

# ---------------------------------------------------------------------------
# Thermal
# ---------------------------------------------------------------------------

$thermalInfo = $null
$zones = Get-HubCimSafe -Namespace 'root/wmi' -ClassName 'MSAcpi_ThermalZoneTemperature' -Label 'ACPI thermal zones'
if ($zones -and $zones.Count -gt 0) {
    $readings = @()
    foreach ($zone in $zones) {
        $raw = Get-HubProp $zone 'CurrentTemperature'
        if ($null -eq $raw) { continue }
        # ACPI reports tenths of a Kelvin.
        $celsius = ([double]$raw / 10.0) - 273.15
        # Unpopulated zones report absolute zero or wild values; drop them
        # rather than charting a -273°C CPU.
        if ($celsius -lt -50 -or $celsius -gt 150) { continue }

        $critRaw = Get-HubProp $zone 'CriticalTripPoint'
        $critical = if ($null -ne $critRaw) { ([double]$critRaw / 10.0) - 273.15 } else { $null }
        if ($null -ne $critical -and ($critical -lt 0 -or $critical -gt 200)) { $critical = $null }

        $readings += [ordered]@{
            zone             = [string](Get-HubProp $zone 'InstanceName' 'thermal zone')
            celsius          = ConvertTo-HubNumber $celsius 1
            criticalCelsius  = ConvertTo-HubNumber $critical 1
        }
    }

    if ($readings.Count -gt 0) {
        $maxTemp = ($readings | ForEach-Object { $_.celsius } | Measure-Object -Maximum).Maximum
        $nearCritical = $false
        foreach ($r in $readings) {
            if ($null -ne $r.criticalCelsius -and ($r.criticalCelsius - $r.celsius) -le 5) {
                $nearCritical = $true
            }
        }
        $thermalInfo = [ordered]@{
            readings     = @($readings)
            maxCelsius   = ConvertTo-HubNumber $maxTemp 1
            nearCritical = $nearCritical
        }
    }
}

if ($null -eq $thermalInfo) {
    Add-HubWarning 'No readable ACPI thermal zone. Most consumer desktops do not implement MSAcpi_ThermalZoneTemperature; vendor tools read the sensors over SMBus instead.'
}

# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------

$interfaces = @()
$adapters = Get-HubCimSafe -ClassName 'Win32_NetworkAdapter' -Filter 'NetEnabled=TRUE' -Label 'network adapters'
$netStats = Get-HubCimSafe -ClassName 'Win32_PerfFormattedData_Tcpip_NetworkInterface' -Label 'network throughput counters'

foreach ($adapter in @($adapters)) {
    if ($null -eq $adapter) { continue }
    $name = [string](Get-HubProp $adapter 'Name' 'adapter')

    $sent = $null
    $received = $null
    if ($netStats) {
        # Counter instance names substitute some punctuation from adapter names.
        $normalised = $name -replace '[\\/\(\)#]', '_'
        foreach ($stat in $netStats) {
            $statName = [string](Get-HubProp $stat 'Name' '')
            if ($statName -eq $normalised -or $statName -eq $name) {
                $sent = Get-HubProp $stat 'BytesSentPersec'
                $received = Get-HubProp $stat 'BytesReceivedPersec'
                break
            }
        }
    }

    $interfaces += [ordered]@{
        name          = $name
        macAddress    = Get-HubProp $adapter 'MACAddress'
        linkSpeedBps  = ConvertTo-HubNumber (Get-HubProp $adapter 'Speed') 0
        status        = [string](Get-HubProp $adapter 'NetConnectionStatus' 'unknown')
        bytesSent     = ConvertTo-HubNumber $sent 0
        bytesReceived = ConvertTo-HubNumber $received 0
    }
}

# ---------------------------------------------------------------------------
# Emit
# ---------------------------------------------------------------------------

$snapshot = [ordered]@{
    schemaVersion      = 1
    capturedAt         = ConvertTo-HubTimestamp
    host               = $hostInfo
    cpu                = $cpuInfo
    memory             = $memoryInfo
    storage            = @($volumes)
    battery            = $batteryInfo
    thermal            = $thermalInfo
    network            = @($interfaces)
    collectionWarnings = Get-HubWarnings
}

Write-HubResult -Payload $snapshot -Depth 8
