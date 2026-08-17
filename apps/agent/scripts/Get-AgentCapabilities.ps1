#Requires -Version 5.1
<#
.SYNOPSIS
    Report what this agent host can actually do.

.DESCRIPTION
    Run once at agent startup. Lets the UI grey out jobs that would fail on
    this machine — an unelevated agent cannot audit autoruns or cycle the USB
    bus — instead of offering them and reporting a failure afterwards.

    Not a catalog job; the agent invokes it directly.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$os = Get-HubCimSafe -ClassName 'Win32_OperatingSystem' -Label 'operating system info'
$osRow = if ($os) { $os[0] } else { $null }

$hasCmdlet = {
    param([string] $Name)
    [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

Write-HubResult -Payload ([ordered]@{
    elevated          = Test-HubElevated
    powerShellVersion = $PSVersionTable.PSVersion.ToString()
    osCaption         = [string](Get-HubProp $osRow 'Caption' 'Windows')
    osVersion         = [string](Get-HubProp $osRow 'Version' '0.0')
    hostname          = $env:COMPUTERNAME
    features          = [ordered]@{
        pnpDevice          = & $hasCmdlet 'Get-PnpDevice'
        defender           = & $hasCmdlet 'Get-MpComputerStatus'
        storageReliability = & $hasCmdlet 'Get-StorageReliabilityCounter'
        scheduledTasks     = & $hasCmdlet 'Get-ScheduledTask'
        netTcpConnection   = & $hasCmdlet 'Get-NetTCPConnection'
        robocopy           = & $hasCmdlet 'robocopy.exe'
        pnputil            = & $hasCmdlet 'pnputil.exe'
    }
    capturedAt        = ConvertTo-HubTimestamp
    warnings          = Get-HubWarnings
}) -Depth 6
