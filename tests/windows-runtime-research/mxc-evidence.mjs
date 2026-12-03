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

export function tokenReader(koffi) {
  const kernel = koffi.load('kernel32.dll');
  const security = koffi.load('advapi32.dll');
  const openProcess = kernel.func('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)');
  const close = kernel.func('int CloseHandle(void *handle)');
  const lastError = kernel.func('uint32_t GetLastError()');
  const free = kernel.func('void *LocalFree(void *memory)');
  const openToken = security.func('int OpenProcessToken(void *process, uint32_t access, _Out_ void **token)');
  const tokenInfo = security.func('int GetTokenInformation(void *token, int kind, void *data, uint32_t size, _Out_ uint32_t *returned)');
  const convertSid = security.func('int ConvertSidToStringSidW(void *sid, _Out_ void **text)');
  const sidAndAttributes = koffi.struct({ Sid: 'void *', Attributes: 'uint32_t' });
  const groupOffset = koffi.offsetof(koffi.struct({ Count: 'uint32_t', First: sidAndAttributes }), 'First');
  const fail = operation => new Error(`${operation}: Win32 ${lastError()}`);

  function sidString(sid) {
    const text = [null];
    if (!convertSid(sid, text)) throw fail('ConvertSidToStringSidW');
    try { return koffi.decode(text[0], 'char16_t', -1); }
    finally { free(text[0]); }
  }

  return pid => {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffffffff) throw new Error('Invalid fixture PID');
    const process = openProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (!process) throw fail('OpenProcess');
    const token = [null];
    try {
      if (!openToken(process, 0x0008, token)) throw fail('OpenProcessToken'); // TOKEN_QUERY
      function query(kind) {
        const returned = [0];
        tokenInfo(token[0], kind, null, 0, returned);
        if (returned[0] < 4 || returned[0] > 65536) throw fail(`GetTokenInformation(${kind}) size`);
        const data = Buffer.alloc(returned[0]);
        if (!tokenInfo(token[0], kind, data, data.length, returned)) throw fail(`GetTokenInformation(${kind})`);
        return data;
      }
      const integrity = query(25); // TokenIntegrityLevel
      const isAppContainer = query(29).readUInt32LE() !== 0; // TokenIsAppContainer
      const caps = query(30); // TokenCapabilities
      const capabilities = [];
      for (let i = 0; i < caps.readUInt32LE(); i++) {
        const offset = groupOffset + i * koffi.sizeof(sidAndAttributes);
        const entry = koffi.decode(caps, offset, sidAndAttributes);
        capabilities.push({ sid: sidString(entry.Sid), attributes: entry.Attributes });
      }
      return { pid, integritySid: sidString(koffi.decode(integrity, sidAndAttributes).Sid), isAppContainer, capabilities };
    } finally {
      if (token[0]) close(token[0]);
      close(process);
    }
  };
}
