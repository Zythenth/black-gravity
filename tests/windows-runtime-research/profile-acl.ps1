param([Parameter(Mandatory = $true)][string] $ProfileRoot)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function New-Totals {
    [ordered]@{
        examinedDirectories = 0
        examinedFiles = 0
        allApplicationPackagesDirectories = 0
        allApplicationPackagesFiles = 0
        allRestrictedApplicationPackagesDirectories = 0
        allRestrictedApplicationPackagesFiles = 0
        unreadableAcls = 0
        unreadableDirectories = 0
        skippedReparsePoints = 0
    }
}

function Measure-Entry($Entry, $Totals, [bool] $Descend) {
    if ($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        $Totals.skippedReparsePoints++
        return
    }
    $suffix = if ($Entry.PSIsContainer) { 'Directories' } else { 'Files' }
    try {
        $acl = Get-Acl -LiteralPath $Entry.FullName
        $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        $Totals["examined$suffix"]++
        $allow = @{}
        foreach ($rule in $rules) {
            $sid = $rule.IdentityReference.Value
            if ($rule.AccessControlType -eq 'Allow' -and
                !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData)) {
                $allow[$sid] = $true
            }
        }
        if ($allow.ContainsKey('S-1-15-2-1')) { $Totals["allApplicationPackages$suffix"]++ }
        if ($allow.ContainsKey('S-1-15-2-2')) { $Totals["allRestrictedApplicationPackages$suffix"]++ }
    } catch { $Totals.unreadableAcls++ }
    if ($Descend -and $Entry.PSIsContainer) {
        $items = Get-ChildItem -LiteralPath $Entry.FullName -Force -ErrorAction SilentlyContinue -ErrorVariable traversal
        if ($traversal.Count) { $Totals.unreadableDirectories++ }
        foreach ($item in $items) { Measure-Entry $item $Totals $true }
    }
}

try {
    $root = Get-Item -LiteralPath $ProfileRoot -Force
    if (!$root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Invalid profile root'
    }
    $groups = @()
    $rootTotals = New-Totals
    Measure-Entry $root $rootTotals $false
    $entries = Get-ChildItem -LiteralPath $ProfileRoot -Force -ErrorAction SilentlyContinue -ErrorVariable traversal
    if ($traversal.Count) { $rootTotals.unreadableDirectories++ }
    foreach ($entry in $entries) {
        if ($entry.PSIsContainer) {
            $totals = New-Totals
            Measure-Entry $entry $totals $true
            $groups += @{ scope = 'directory'; group = $entry.Name; counts = $totals }
        } else {
            Measure-Entry $entry $rootTotals $false
        }
    }
    $groups = @(@{ scope = 'profile-root'; counts = $rootTotals }) + $groups
    ConvertTo-Json -InputObject @{ groups = $groups } -Depth 5 -Compress
} catch {
    # Do not report filenames or raw exception strings from the profile scan.
    ConvertTo-Json -InputObject @{ error = $_.Exception.GetType().Name } -Compress
    exit 1
}
