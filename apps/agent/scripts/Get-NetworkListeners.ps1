#Requires -Version 5.1
<#
.SYNOPSIS
    List listening sockets with the owning process and its signature status.

.DESCRIPTION
    Part of the security audit surface. The useful signal is not "a port is
    open" but "a port is open and the process holding it is unsigned, or lives
    somewhere user-writable". Both facts are reported per listener so the UI can
    rank them; neither is treated as proof of compromise on its own, since
    plenty of legitimate software is unsigned.
#>
[CmdletBinding()]
param(
    [switch] $IncludeLoopback
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

Assert-HubElevated -Action 'Listing socket owners'

if (-not (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) {
    Write-HubFailure -Message 'Get-NetTCPConnection is unavailable on this system'
}

$listeners = Invoke-HubSafe -Label 'TCP listeners' -Fallback @() -Script {
    @(Get-NetTCPConnection -State Listen -ErrorAction Stop)
}

# Signature checks hit the disk and can be slow, so each executable is checked
# once even when it holds a dozen sockets.
$signatureCache = @{}

function Get-SignatureInfo {
    param([string] $Path)

    if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
    if ($signatureCache.ContainsKey($Path)) { return $signatureCache[$Path] }

    $info = Invoke-HubSafe -Label "signature check for $Path" -Script {
        $sig = Get-AuthenticodeSignature -FilePath $Path -ErrorAction Stop
        [ordered]@{
            status = [string]$sig.Status
            signer = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { $null }
        }
    }

    $signatureCache[$Path] = $info
    return $info
}

# Paths any standard user can write to are where persistence usually lives.
$userWritablePrefixes = @(
    $env:TEMP, $env:APPDATA, $env:LOCALAPPDATA, $env:PUBLIC,
    (Join-Path $env:SystemDrive 'Users'), (Join-Path $env:SystemDrive 'ProgramData')
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

$results = @()
foreach ($conn in $listeners) {
    $local = [string](Get-HubProp $conn 'LocalAddress' '')

    if (-not $IncludeLoopback) {
        if ($local -eq '127.0.0.1' -or $local -eq '::1') { continue }
    }

    $ownerPid = Get-HubProp $conn 'OwningProcess'
    $procName = $null
    $procPath = $null

    if ($null -ne $ownerPid) {
        $proc = Invoke-HubSafe -Label "process $ownerPid" -Script {
            Get-Process -Id ([int]$ownerPid) -ErrorAction Stop
        }
        if ($proc) {
            $procName = [string](Get-HubProp $proc 'ProcessName' '')
            $procPath = Get-HubProp $proc 'Path'
        }
    }

    $signature = if ($procPath) { Get-SignatureInfo -Path ([string]$procPath) } else { $null }

    $userWritable = $false
    if ($procPath) {
        foreach ($prefix in $userWritablePrefixes) {
            if ([string]$procPath -like "$prefix*") { $userWritable = $true; break }
        }
    }

    $results += [ordered]@{
        localAddress      = $local
        localPort         = [int](Get-HubProp $conn 'LocalPort' 0)
        processId         = if ($null -ne $ownerPid) { [int]$ownerPid } else { $null }
        processName       = $procName
        processPath       = $procPath
        signatureStatus   = if ($signature) { $signature.status } else { 'Unknown' }
        signer            = if ($signature) { $signature.signer } else { $null }
        inUserWritablePath = $userWritable
    }
}

$unsigned = @($results | Where-Object { $_.signatureStatus -ne 'Valid' })

Write-HubResult -Payload ([ordered]@{
    listeners            = @($results | Sort-Object -Property localPort)
    listenerCount        = $results.Count
    unsignedCount        = $unsigned.Count
    userWritableCount    = @($results | Where-Object { $_.inUserWritablePath }).Count
    note                 = 'Unsigned binaries are common and legitimate. Treat this as a list to review, not a verdict.'
    capturedAt           = ConvertTo-HubTimestamp
    warnings             = Get-HubWarnings
})
