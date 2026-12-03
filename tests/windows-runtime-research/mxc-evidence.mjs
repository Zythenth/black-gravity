import { execFileSync } from 'node:child_process';
import path from 'node:path';

const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
// The CI step runs under pwsh. Do not let Windows PowerShell load its modules.
const windowsPowerShellEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => name.toLowerCase() !== 'psmodulepath'));
const quotePs = value => "'" + value.replaceAll("'", "''") + "'";
function ps(script) {
  const prelude = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n";
  const encoded = Buffer.from(prelude + script, 'utf16le').toString('base64');
  const result = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', env: windowsPowerShellEnv, timeout: 90000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  return JSON.parse(result.replace(/^\uFEFF/, ''));
}

export function windowsHost() {
  return ps(`
    $os = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $sacSource = 'Get-MpComputerStatus'
    try { $sac = (Get-MpComputerStatus -ErrorAction Stop).SmartAppControlState }
    catch { $sacQueryError = $_.Exception.Message }
    if (!$sac) {
      $sacSource = 'VerifiedAndReputablePolicyState'
      $sac = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy' -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
    }
    ConvertTo-Json -InputObject @{edition=$os.EditionID; build="$($os.CurrentBuild).$($os.UBR)"; elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); smartAppControl=[string]$sac; smartAppControlSource=$sacSource; smartAppControlQueryError=$sacQueryError}`);
}

export function signatures(files) {
  return ps(`
    Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security') -ErrorAction Stop
    $records = @(foreach ($file in @(${files.map(quotePs).join(',')})) {
      try {
        $sign = Get-AuthenticodeSignature -LiteralPath $file -ErrorAction Stop
        @{path=$file;status=[string]$sign.Status;statusMessage=$sign.StatusMessage;subject=$sign.SignerCertificate.Subject;issuer=$sign.SignerCertificate.Issuer;thumbprint=$sign.SignerCertificate.Thumbprint;sha256=(Get-FileHash -LiteralPath $file).Hash}
      } catch { @{path=$file;error=$_.Exception.Message} }
    })
    ConvertTo-Json -Depth 5 -InputObject $records`);
}

export function codeIntegrity(started, finished, root, sdkDirectory) {
  const stems = [root, sdkDirectory].map(directory => path.basename(path.resolve(directory))).filter(Boolean);
  return ps(`
    $log = 'Microsoft-Windows-CodeIntegrity/Operational'
    if (!(Get-WinEvent -ListLog $log).IsEnabled) { throw 'Code Integrity channel disabled' }
    try {
      $events = @(Get-WinEvent -FilterHashtable @{LogName=$log; StartTime=[datetime]${quotePs(started)}; EndTime=[datetime]${quotePs(finished)}; Id=3033,3034,3076,3077,3089,3118})
    } catch {
      if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
      $events = @()
    }
    $stems = @(${stems.map(quotePs).join(',')})
    $records = @(foreach ($event in $events) {
      $xml = $event.ToXml()
      $matchesDirectory = @($stems | Where-Object { $xml.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0
      if ($matchesDirectory -or $xml -match 'wxc-|mxc_ffi|mxc-diagnostic-console|wslcsdk|black-gravity-controller-|black-gravity-inspector-') {
        @{id=$event.Id;record=$event.RecordId;utc=$event.TimeCreated.ToUniversalTime().ToString('o');xml=$xml}
      }
    })
    ConvertTo-Json -Depth 6 -InputObject $records`);
}
