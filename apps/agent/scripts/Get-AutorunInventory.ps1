#Requires -Version 5.1
<#
.SYNOPSIS
    Enumerate startup entries, scheduled tasks, and auto-start services.

.DESCRIPTION
    Covers the persistence locations that account for most real-world autostart
    abuse: the Run/RunOnce keys under both hives, the Startup folders, scheduled
    tasks, and services set to start automatically. This is not a full Autoruns
    replacement — Sysinternals checks well over a hundred locations — and the
    output says so rather than implying the machine is clean.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

Assert-HubElevated -Action 'Enumerating autorun entries'

$runKeys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run',
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce',
    'HKLM:\SOFTWARE\Wow6432Node\Microsoft\Windows\CurrentVersion\Run',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce'
)

$registryEntries = @()
foreach ($key in $runKeys) {
    if (-not (Test-Path $key)) { continue }

    $props = Invoke-HubSafe -Label "registry key $key" -Script { Get-ItemProperty -Path $key -ErrorAction Stop }
    if ($null -eq $props) { continue }

    foreach ($prop in $props.PSObject.Properties) {
        if ($prop.Name -like 'PS*') { continue }
        $registryEntries += [ordered]@{
            location = $key
            name     = $prop.Name
            command  = [string]$prop.Value
        }
    }
}

$startupFolders = @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'),
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\Startup')
)

$startupItems = @()
foreach ($folder in $startupFolders) {
    if (-not (Test-Path $folder)) { continue }
    $files = Invoke-HubSafe -Label "startup folder $folder" -Fallback @() -Script {
        @(Get-ChildItem -Path $folder -File -ErrorAction Stop)
    }
    foreach ($file in $files) {
        $startupItems += [ordered]@{
            location     = $folder
            name         = $file.Name
            path         = $file.FullName
            modifiedAt   = ConvertTo-HubTimestamp $file.LastWriteTime
        }
    }
}

$tasks = @()
if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
    $all = Invoke-HubSafe -Label 'scheduled tasks' -Fallback @() -Script {
        @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.State -ne 'Disabled' })
    }

    foreach ($task in $all) {
        # The stock Microsoft tasks are enormous in number and uninteresting;
        # third-party tasks are where the signal is.
        $path = [string](Get-HubProp $task 'TaskPath' '\')
        if ($path -like '\Microsoft\Windows\*') { continue }

        $actions = @()
        $taskActions = Get-HubProp $task 'Actions'
        foreach ($action in @($taskActions)) {
            $exe = Get-HubProp $action 'Execute'
            if ($exe) {
                $actions += [ordered]@{
                    execute   = [string]$exe
                    arguments = Get-HubProp $action 'Arguments'
                }
            }
        }

        $tasks += [ordered]@{
            name    = [string](Get-HubProp $task 'TaskName' '?')
            path    = $path
            state   = [string](Get-HubProp $task 'State' 'Unknown')
            author  = Get-HubProp $task 'Author'
            actions = @($actions)
        }
    }
} else {
    Add-HubWarning 'ScheduledTasks module unavailable; task list omitted.'
}

$services = @()
$autoServices = Get-HubCimSafe -ClassName 'Win32_Service' -Filter "StartMode='Auto'" -Label 'auto-start services'
foreach ($svc in @($autoServices)) {
    if ($null -eq $svc) { continue }
    $pathName = [string](Get-HubProp $svc 'PathName' '')

    # An unquoted service path containing spaces is exploitable for privilege
    # escalation, so it is worth calling out explicitly.
    $unquotedRisk = $false
    if ($pathName -and -not $pathName.StartsWith('"')) {
        $exePart = ($pathName -split '\s+')[0]
        if ($pathName -match '\s' -and $exePart -notmatch '\.exe$') { $unquotedRisk = $true }
    }

    $services += [ordered]@{
        name          = [string](Get-HubProp $svc 'Name' '?')
        displayName   = [string](Get-HubProp $svc 'DisplayName' '')
        state         = [string](Get-HubProp $svc 'State' 'Unknown')
        startName     = Get-HubProp $svc 'StartName'
        pathName      = $pathName
        unquotedPathRisk = $unquotedRisk
    }
}

Write-HubResult -Payload ([ordered]@{
    registryRunKeys = @($registryEntries)
    startupFolders  = @($startupItems)
    scheduledTasks  = @($tasks)
    autoServices    = @($services)
    totals          = [ordered]@{
        registry      = $registryEntries.Count
        startupFolder = $startupItems.Count
        tasks         = $tasks.Count
        services      = $services.Count
        unquotedPaths = @($services | Where-Object { $_.unquotedPathRisk }).Count
    }
    coverageNote    = 'Covers Run/RunOnce keys, Startup folders, non-Microsoft scheduled tasks, and auto-start services. Sysinternals Autoruns checks many more locations; a clean result here is not proof of a clean system.'
    capturedAt      = ConvertTo-HubTimestamp
    warnings        = Get-HubWarnings
} ) -Depth 12
