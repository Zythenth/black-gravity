param([int]$Owner, [string]$StopFile, [string]$OutputFile)

$ErrorActionPreference = 'Stop'
$seen = @{}
$descendants = @{}
$descendants[$Owner] = $true
try {
  while (!(Test-Path -LiteralPath $StopFile)) {
    $processes = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, ExecutablePath, CreationDate, Name
    do {
      $added = $false
      foreach ($process in $processes) {
        $id = [int]$process.ProcessId
        $parent = [int]$process.ParentProcessId
        if ($descendants.ContainsKey($parent) -and !$descendants.ContainsKey($id)) {
          $descendants[$id] = $true
          $added = $true
        }
      }
    } while ($added)
    foreach ($process in $processes) {
      $id = [int]$process.ProcessId
      if (!$descendants.ContainsKey($id)) { continue }
      $key = "$id/$($process.CreationDate)"
      if ($seen.ContainsKey($key)) { continue }
      $seen[$key] = $true
      [pscustomobject]@{
        pid = $id
        parent = $process.ParentProcessId
        name = $process.Name
        path = $process.ExecutablePath
        created = $process.CreationDate.ToUniversalTime().ToString('o')
      } | ConvertTo-Json -Compress | Add-Content -LiteralPath $OutputFile -Encoding UTF8
    }
    Start-Sleep -Milliseconds 125
  }
} catch {
  Write-Error $_
  exit 1
}
