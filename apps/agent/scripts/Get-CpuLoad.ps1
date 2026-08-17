#Requires -Version 5.1
<#
.SYNOPSIS
    Sample CPU utilisation and list the heaviest processes.
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 50)]
    [int] $TopN = 10
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$cpu = Get-HubCimSafe -ClassName 'Win32_Processor' -Label 'processor info'
$cpuRow = if ($cpu) { $cpu[0] } else { $null }

$perCore = @()
$totalLoad = 0.0
$perf = Get-HubCimSafe -ClassName 'Win32_PerfFormattedData_PerfOS_Processor' -Label 'processor counters'
foreach ($row in @($perf)) {
    if ($null -eq $row) { continue }
    $name = [string](Get-HubProp $row 'Name' '')
    $busy = Get-HubProp $row 'PercentProcessorTime'
    if ($null -eq $busy) { continue }

    if ($name -eq '_Total') {
        $totalLoad = [double]$busy
    } else {
        $perCore += [ordered]@{ core = $name; loadPercent = ConvertTo-HubNumber ([double]$busy) 1 }
    }
}

# Per-process CPU percentages are cumulative-since-start in a single CIM
# sample, which is misleading as an "is it busy now" figure. Two samples a
# second apart give an actual rate.
$processes = @()
$first = Invoke-HubSafe -Label 'process sample 1' -Fallback @() -Script {
    @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -ErrorAction Stop |
        Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' })
}

if ($first.Count -gt 0) {
    Start-Sleep -Milliseconds 1000
    $second = Invoke-HubSafe -Label 'process sample 2' -Fallback @() -Script {
        @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -ErrorAction Stop |
            Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' })
    }

    $firstById = @{}
    foreach ($p in $first) {
        $id = Get-HubProp $p 'IDProcess'
        if ($null -ne $id) { $firstById[[int]$id] = $p }
    }

    $logicalCores = [double][Environment]::ProcessorCount
    foreach ($p in $second) {
        $id = Get-HubProp $p 'IDProcess'
        if ($null -eq $id) { continue }
        $prev = $firstById[[int]$id]
        if ($null -eq $prev) { continue }

        $t1 = Get-HubProp $prev 'PercentProcessorTime'
        $t2 = Get-HubProp $p 'PercentProcessorTime'
        $ts1 = Get-HubProp $prev 'Timestamp_Sys100NS'
        $ts2 = Get-HubProp $p 'Timestamp_Sys100NS'
        if ($null -eq $t1 -or $null -eq $t2 -or $null -eq $ts1 -or $null -eq $ts2) { continue }

        $deltaTime = [double]$ts2 - [double]$ts1
        if ($deltaTime -le 0) { continue }

        $usage = (([double]$t2 - [double]$t1) / $deltaTime) * 100.0 / $logicalCores
        if ($usage -lt 0) { continue }

        $processes += [ordered]@{
            name          = [string](Get-HubProp $p 'Name' 'unknown')
            pid           = [int]$id
            cpuPercent    = ConvertTo-HubNumber ([math]::Min(100, $usage)) 1
            workingSetMb  = ConvertTo-HubNumber (([double](Get-HubProp $p 'WorkingSetPrivate' 0)) / 1MB) 1
        }
    }

    $processes = @($processes | Sort-Object -Property cpuPercent -Descending | Select-Object -First $TopN)
} else {
    Add-HubWarning 'Per-process CPU sampling unavailable; performance counters may need rebuilding (lodctr /R).'
}

$currentClock = Get-HubProp $cpuRow 'CurrentClockSpeed'
$maxClock = Get-HubProp $cpuRow 'MaxClockSpeed'
$throttling = $false
if ($null -ne $currentClock -and $null -ne $maxClock -and [double]$maxClock -gt 0) {
    $throttling = (([double]$currentClock / [double]$maxClock) -lt 0.75) -and ($totalLoad -gt 50)
}

Write-HubResult -Payload ([ordered]@{
    model               = [string](Get-HubProp $cpuRow 'Name' 'Unknown processor')
    loadPercent         = ConvertTo-HubNumber ([math]::Min(100, [math]::Max(0, $totalLoad))) 1
    clockMhz            = ConvertTo-HubNumber $currentClock 0
    maxClockMhz         = ConvertTo-HubNumber $maxClock 0
    throttlingSuspected = $throttling
    perCore             = @($perCore)
    topProcesses        = @($processes)
    capturedAt          = ConvertTo-HubTimestamp
    warnings            = Get-HubWarnings
})
