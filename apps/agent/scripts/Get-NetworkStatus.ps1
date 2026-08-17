#Requires -Version 5.1
<#
.SYNOPSIS
    List network adapters, addresses, link speed, and current throughput.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'HubCommon.psm1') -Force
Reset-HubWarnings

$adapters = @()

if (Get-Command Get-NetAdapter -ErrorAction SilentlyContinue) {
    $netAdapters = Invoke-HubSafe -Label 'network adapters' -Fallback @() -Script {
        @(Get-NetAdapter -ErrorAction Stop | Where-Object { $_.Status -eq 'Up' })
    }

    foreach ($adapter in $netAdapters) {
        $ifIndex = Get-HubProp $adapter 'ifIndex'

        $addresses = @()
        if ($null -ne $ifIndex -and (Get-Command Get-NetIPAddress -ErrorAction SilentlyContinue)) {
            $ips = Invoke-HubSafe -Label "addresses for interface $ifIndex" -Fallback @() -Script {
                @(Get-NetIPAddress -InterfaceIndex ([int]$ifIndex) -ErrorAction Stop)
            }
            foreach ($ip in $ips) {
                $addresses += [ordered]@{
                    address      = [string](Get-HubProp $ip 'IPAddress' '')
                    family       = [string](Get-HubProp $ip 'AddressFamily' '')
                    prefixLength = [int](Get-HubProp $ip 'PrefixLength' 0)
                }
            }
        }

        $adapters += [ordered]@{
            name             = [string](Get-HubProp $adapter 'Name' 'adapter')
            interfaceDescription = [string](Get-HubProp $adapter 'InterfaceDescription' '')
            macAddress       = Get-HubProp $adapter 'MacAddress'
            linkSpeedBps     = ConvertTo-HubNumber (Get-HubProp $adapter 'LinkSpeed') 0
            status           = [string](Get-HubProp $adapter 'Status' 'Unknown')
            mediaType        = if ($null -ne (Get-HubProp $adapter 'MediaType')) { [string](Get-HubProp $adapter 'MediaType') } else { $null }
            addresses        = @($addresses)
        }
    }
} else {
    Add-HubWarning 'NetAdapter cmdlets unavailable; falling back to CIM.'
    $cimAdapters = Get-HubCimSafe -ClassName 'Win32_NetworkAdapter' -Filter 'NetEnabled=TRUE' -Label 'network adapters'
    foreach ($adapter in @($cimAdapters)) {
        if ($null -eq $adapter) { continue }
        $adapters += [ordered]@{
            name                 = [string](Get-HubProp $adapter 'Name' 'adapter')
            interfaceDescription = [string](Get-HubProp $adapter 'Description' '')
            macAddress           = Get-HubProp $adapter 'MACAddress'
            linkSpeedBps         = ConvertTo-HubNumber (Get-HubProp $adapter 'Speed') 0
            status               = 'Up'
            mediaType            = $null
            addresses            = @()
        }
    }
}

$profiles = @()
if (Get-Command Get-NetConnectionProfile -ErrorAction SilentlyContinue) {
    $connProfiles = Invoke-HubSafe -Label 'connection profiles' -Fallback @() -Script {
        @(Get-NetConnectionProfile -ErrorAction Stop)
    }
    foreach ($p in $connProfiles) {
        $profiles += [ordered]@{
            name            = [string](Get-HubProp $p 'Name' '')
            networkCategory = [string](Get-HubProp $p 'NetworkCategory' '')
            ipv4Connectivity = [string](Get-HubProp $p 'IPv4Connectivity' '')
        }
    }
}

Write-HubResult -Payload ([ordered]@{
    adapters   = @($adapters)
    profiles   = @($profiles)
    capturedAt = ConvertTo-HubTimestamp
    warnings   = Get-HubWarnings
}) -Depth 8
