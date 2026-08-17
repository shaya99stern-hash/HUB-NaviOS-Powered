#Requires -Version 5.1
<#
.SYNOPSIS
    Trigger a Plug and Play rescan for newly attached hardware.

.DESCRIPTION
    Equivalent to "Scan for hardware changes" in Device Manager. Gentler than a
    bus re-enumeration: it asks Windows to look for new devices without cycling
    anything that is already working, so it is the right first attempt when a
    device has not appeared after being plugged in.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

Assert-HubElevated -Action 'Device rescan'

$before = Invoke-HubSafe -Label 'pre-scan enumeration' -Fallback @() -Script {
    @(Get-PnpDevice -ErrorAction Stop | Where-Object { $_.Present })
}

$method = $null
$ok = $false

# pnputil ships with Windows 10 1607 and later and is the documented way to do
# this. Falling back to the Device Manager COM path keeps older builds working.
if (Get-Command pnputil.exe -ErrorAction SilentlyContinue) {
    $output = & pnputil.exe /scan-devices 2>&1
    $ok = $LASTEXITCODE -eq 0
    $method = 'pnputil /scan-devices'
    if (-not $ok) {
        Add-HubWarning "pnputil exited with code $LASTEXITCODE : $($output -join ' ')"
    }
}

if (-not $ok) {
    $fallback = Invoke-HubSafe -Label 'CfgMgr rescan' -Script {
        $signature = @'
[DllImport("CfgMgr32.dll", SetLastError = true)]
public static extern int CM_Locate_DevNodeW(ref IntPtr pdnDevInst, string pDeviceID, int ulFlags);
[DllImport("CfgMgr32.dll", SetLastError = true)]
public static extern int CM_Reenumerate_DevNode(IntPtr dnDevInst, int ulFlags);
'@
        $cfgMgr = Add-Type -MemberDefinition $signature -Name 'HubCfgMgr' -Namespace 'Hub' -PassThru
        $devInst = [IntPtr]::Zero
        $locate = $cfgMgr::CM_Locate_DevNodeW([ref]$devInst, $null, 0)
        if ($locate -ne 0) { throw "CM_Locate_DevNode returned $locate" }
        $reenum = $cfgMgr::CM_Reenumerate_DevNode($devInst, 0)
        if ($reenum -ne 0) { throw "CM_Reenumerate_DevNode returned $reenum" }
        return $true
    }

    if ($fallback) {
        $ok = $true
        $method = 'CfgMgr32 CM_Reenumerate_DevNode'
    }
}

if (-not $ok) {
    Write-HubFailure -Message 'Device rescan failed' -Detail 'Neither pnputil nor the CfgMgr32 fallback succeeded.'
}

Start-Sleep -Seconds 3

$after = Invoke-HubSafe -Label 'post-scan enumeration' -Fallback @() -Script {
    @(Get-PnpDevice -ErrorAction Stop | Where-Object { $_.Present })
}

$beforeIds = @{}
foreach ($d in $before) {
    $id = Get-HubProp $d 'InstanceId'
    if ($id) { $beforeIds[[string]$id] = $true }
}

$newDevices = @()
foreach ($d in $after) {
    $id = [string](Get-HubProp $d 'InstanceId' '')
    if ($id -and -not $beforeIds.ContainsKey($id)) {
        $newDevices += [ordered]@{
            instanceId   = $id
            friendlyName = [string](Get-HubProp $d 'FriendlyName' 'Unnamed device')
            class        = [string](Get-HubProp $d 'Class' 'Unknown')
            status       = [string](Get-HubProp $d 'Status' 'Unknown')
        }
    }
}

Write-HubResult -Payload ([ordered]@{
    ok             = $true
    method         = $method
    devicesBefore  = $before.Count
    devicesAfter   = $after.Count
    newDevices     = @($newDevices)
    newDeviceCount = $newDevices.Count
    capturedAt     = ConvertTo-HubTimestamp
    warnings       = Get-HubWarnings
}) -Depth 6
