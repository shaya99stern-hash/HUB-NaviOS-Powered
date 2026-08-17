#Requires -Version 5.1
<#
.SYNOPSIS
    Cycle USB hubs or host controllers to force bus re-enumeration.

.DESCRIPTION
    Disables and re-enables USB hub or controller devices, which makes Windows
    re-run enumeration and descriptor exchange for everything downstream. This
    is the standard fix for a device that enumerates as "Unknown Device" or a
    port that has stopped responding without a reboot.

    Scope is restricted to hubs and controllers by device class. That
    restriction is the whole safety story for this job: the same disable/enable
    primitive aimed at a storage controller takes the boot volume offline, and
    aimed at a network adapter disconnects the machine that is being managed
    remotely.

    Keyboards and mice are also on the USB bus. A re-enumeration cycles them
    too, so if this is run on a machine you are physically using, input will
    drop for a few seconds.
#>
[CmdletBinding()]
param(
    [ValidateSet('hubs', 'controllers')]
    [string] $Scope = 'hubs',

    [ValidatePattern('^[A-Za-z0-9\\&_.{}\-#]+$')]
    [string] $InstanceId,

    [ValidateRange(250, 15000)]
    [int] $SettleMs = 2000
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

Assert-HubElevated -Action 'USB bus re-enumeration'

foreach ($cmd in @('Get-PnpDevice', 'Disable-PnpDevice', 'Enable-PnpDevice')) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        Write-HubFailure -Message "$cmd is unavailable" -Detail 'The PnpDevice module is required for this job.'
    }
}

# Match on the device's own class/service rather than its friendly name, which
# is vendor-supplied text and localised.
$candidates = Invoke-HubSafe -Label 'USB device enumeration' -Fallback @() -Script {
    @(Get-PnpDevice -Class 'USB' -ErrorAction Stop | Where-Object { $_.Status -eq 'OK' })
}

if ($candidates.Count -eq 0) {
    Write-HubFailure -Message 'No USB devices found in a resettable state'
}

if ($InstanceId) {
    $targets = @($candidates | Where-Object { $_.InstanceId -eq $InstanceId })
    if ($targets.Count -eq 0) {
        Write-HubFailure -Message 'Requested device not found among resettable USB devices' -Detail $InstanceId
    }
} elseif ($Scope -eq 'controllers') {
    # Host controllers present as USB\ROOT_HUB* or carry the usbxhci/usbehci service.
    $targets = @($candidates | Where-Object {
        $_.InstanceId -like 'USB\ROOT_HUB*' -or $_.Service -in @('usbxhci', 'usbehci', 'usbohci', 'usbuhci')
    })
} else {
    $targets = @($candidates | Where-Object { $_.Service -eq 'usbhub' -or $_.InstanceId -like 'USB\ROOT_HUB*' })
}

if ($targets.Count -eq 0) {
    Write-HubFailure -Message "No devices matched scope '$Scope'" `
        -Detail 'This system may use a controller driver this job does not recognise.'
}

$results = @()
foreach ($device in $targets) {
    $id = [string](Get-HubProp $device 'InstanceId' '?')
    $name = [string](Get-HubProp $device 'FriendlyName' $id)

    $disabled = $false
    $reenabled = $false
    $errorText = $null

    try {
        Disable-PnpDevice -InstanceId $id -Confirm:$false -ErrorAction Stop
        $disabled = $true
        Start-Sleep -Milliseconds $SettleMs
    } catch {
        $errorText = "disable failed: $($_.Exception.Message)"
    }

    # Re-enable is attempted even when disable reported an error: a device left
    # disabled is a far worse outcome than a redundant enable call, and the
    # disable may have partially applied.
    try {
        Enable-PnpDevice -InstanceId $id -Confirm:$false -ErrorAction Stop
        $reenabled = $true
    } catch {
        $msg = "enable failed: $($_.Exception.Message)"
        $errorText = if ($errorText) { "$errorText; $msg" } else { $msg }
    }

    if ($disabled -and -not $reenabled) {
        Add-HubWarning "Device '$name' was disabled but could not be re-enabled. Re-enable it from Device Manager."
    }

    $results += [ordered]@{
        instanceId = $id
        name       = $name
        disabled   = $disabled
        reenabled  = $reenabled
        error      = $errorText
    }
}

Start-Sleep -Milliseconds $SettleMs

$after = Invoke-HubSafe -Label 'post-reset enumeration' -Fallback @() -Script {
    @(Get-PnpDevice -Class 'USB' -ErrorAction Stop)
}

$problems = @($after | Where-Object { $_.Status -ne 'OK' } | ForEach-Object {
    [ordered]@{
        instanceId = [string]$_.InstanceId
        name       = [string]$_.FriendlyName
        status     = [string]$_.Status
    }
})

$allRecovered = @($results | Where-Object { -not $_.reenabled }).Count -eq 0

Write-HubResult -Payload ([ordered]@{
    ok               = $allRecovered
    scope            = $Scope
    devicesCycled    = @($results)
    cycledCount      = $results.Count
    devicesAfter     = $after.Count
    problemDevices   = $problems
    settleMs         = $SettleMs
    capturedAt       = ConvertTo-HubTimestamp
    warnings         = Get-HubWarnings
}) -Depth 8

if (-not $allRecovered) { exit 1 }
