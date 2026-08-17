#Requires -Version 5.1
<#
.SYNOPSIS
    Shared helpers for Hub Powered by NaviOS job scripts.

.DESCRIPTION
    Targets Windows PowerShell 5.1 so the agent runs on a stock Windows install
    with nothing extra to download. PowerShell 7 works too.

    Every job script emits exactly one JSON object on stdout and nothing else.
    The agent parses that object; anything written outside it (Write-Host,
    progress bars, stray pipeline output) corrupts the result, so the helpers
    here funnel diagnostics into a warnings array carried inside the payload.
#>

Set-StrictMode -Version Latest

# Hardware and OS queries fail in ordinary ways: a class is not implemented on
# this platform, a namespace needs elevation, a driver does not answer. Those
# are facts to report, not reasons to abort a whole snapshot.
$script:Warnings = New-Object System.Collections.ArrayList

function Reset-HubWarnings {
    [CmdletBinding()]
    param()
    $script:Warnings.Clear()
}

function Add-HubWarning {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string] $Message)
    [void] $script:Warnings.Add($Message)
}

function Get-HubWarnings {
    [CmdletBinding()]
    param()
    return @($script:Warnings.ToArray())
}

<#
.SYNOPSIS
    Run a CIM query, returning $null and recording a warning if it is unavailable.
#>
function Get-HubCimSafe {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string] $ClassName,
        [string] $Namespace = 'root/cimv2',
        [string] $Filter,
        [string] $Label
    )

    $describe = if ($Label) { $Label } else { "$Namespace/$ClassName" }

    try {
        $params = @{ ClassName = $ClassName; Namespace = $Namespace; ErrorAction = 'Stop' }
        if ($Filter) { $params['Filter'] = $Filter }
        return @(Get-CimInstance @params)
    } catch {
        Add-HubWarning "$describe unavailable: $($_.Exception.Message)"
        return $null
    }
}

<#
.SYNOPSIS
    Run a scriptblock, converting a failure into a warning instead of a throw.
#>
function Invoke-HubSafe {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][scriptblock] $Script,
        [Parameter(Mandatory)][string] $Label,
        $Fallback = $null
    )

    try {
        return & $Script
    } catch {
        Add-HubWarning "$Label failed: $($_.Exception.Message)"
        return $Fallback
    }
}

function Test-HubElevated {
    [CmdletBinding()]
    param()
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

<#
.SYNOPSIS
    Read a property that may not exist on this machine's CIM classes.

.DESCRIPTION
    WMI/CIM classes differ between OEMs, Windows builds, and driver versions:
    Win32_Battery exposes different properties on a Dell laptop than on a
    Surface, and several are absent entirely on desktops. Under Set-StrictMode
    a direct property access on a missing member is a terminating error, which
    would abort an otherwise complete snapshot over one optional field.
#>
function Get-HubProp {
    [CmdletBinding()]
    param(
        $InputObject,
        [Parameter(Mandatory)][string] $Name,
        $Default = $null
    )

    if ($null -eq $InputObject) { return $Default }

    try {
        $member = $InputObject.PSObject.Properties[$Name]
        if ($null -eq $member) { return $Default }
        $value = $member.Value
        if ($null -eq $value) { return $Default }
        return $value
    } catch {
        return $Default
    }
}

<#
.SYNOPSIS
    Format a timestamp the way zod's .datetime() validator expects.
#>
function ConvertTo-HubTimestamp {
    [CmdletBinding()]
    param([datetime] $Value = (Get-Date))
    return $Value.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
}

<#
.SYNOPSIS
    Round to a fixed precision, passing $null through untouched.

.DESCRIPTION
    Distinguishing "not measured" from "measured as zero" matters here: a
    battery wear figure of 0 means a healthy pack, whereas null means the
    firmware refused to say. Collapsing the two would turn a missing reading
    into a clean bill of health.
#>
function ConvertTo-HubNumber {
    [CmdletBinding()]
    param($Value, [int] $Decimals = 2)

    if ($null -eq $Value) { return $null }
    try {
        $d = [double] $Value
        if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return $null }
        return [math]::Round($d, $Decimals)
    } catch {
        return $null
    }
}

<#
.SYNOPSIS
    Emit the single JSON result object and nothing else.

.DESCRIPTION
    -Compress keeps payloads small, which matters because these land in a
    jsonb column on a 500 MB free-tier database.
#>
function Write-HubResult {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)] $Payload,
        [int] $Depth = 10
    )

    $json = $Payload | ConvertTo-Json -Depth $Depth -Compress
    [Console]::Out.Write($json)
}

<#
.SYNOPSIS
    Emit a structured failure and exit non-zero.
#>
function Write-HubFailure {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string] $Message,
        [string] $Detail = ''
    )

    $payload = [ordered]@{
        ok       = $false
        error    = $Message
        detail   = $Detail
        warnings = Get-HubWarnings
    }
    [Console]::Out.Write(($payload | ConvertTo-Json -Depth 4 -Compress))
    exit 1
}

<#
.SYNOPSIS
    Guard for jobs the catalog marks requiresElevation.
#>
function Assert-HubElevated {
    [CmdletBinding()]
    param([string] $Action = 'this job')

    if (-not (Test-HubElevated)) {
        Write-HubFailure -Message "$Action requires an elevated agent" `
            -Detail 'Run the agent from an Administrator shell, or install it as a service running as LocalSystem.'
    }
}

Export-ModuleMember -Function `
    Reset-HubWarnings, Add-HubWarning, Get-HubWarnings, Get-HubCimSafe, Invoke-HubSafe, `
    Test-HubElevated, Get-HubProp, ConvertTo-HubTimestamp, ConvertTo-HubNumber, `
    Write-HubResult, Write-HubFailure, Assert-HubElevated
