# Windows LPAC runtime comparison

Run from the repository root in a disposable checkout on Windows x64 with Smart App Control **On**, using official Node 24 with adjacent npm and Git for Windows. A Go toolchain on the current process `PATH` enables the Go pair; it can come from a user-local ZIP distribution. The kit does not install a toolchain. Keep Smart App Control and Defender settings as they are.

```powershell
npm ci
npm run build
node .\tests\windows-runtime-research\run.mjs --sac-enforced --frameworks
```

`--frameworks` prepares pinned Jest and Vitest examples against the public npm registry outside LPAC, with lifecycle scripts disabled and a disposable npm cache. Each successful host installation is copied to all four alternatives; its lockfile is retained. Alternative C explicitly attempts the pinned portable runtime preparation. The kit never starts an MCP server or uses the official state or cache. All commands inside LPAC go through the same `executeWindowsTest` controller and policy. Downloads occur only during preparation, never to retry a failing project outside LPAC.

| Alternative | What changes for the experiment |
|---|---|
| A | Official Node runs the unchanged external-project fixtures. Two extra Go commands model migrating an owned stdout/stderr capture test and a Git capture call. This is not a migration of the suite or a fix to external Node projects. A compiled Go executable is unsigned. |
| B | Official Node with `--test-isolation=none` for `node:test` and the npm script that invokes it. Explicit `spawnSync`, Jest, Vitest and the other npm lifecycle are unchanged. |
| C | Current pinned portable Node and cache inspector. Eligible Node/npm rows must show `portableNode` in the receipt. Git as a direct command does not require portable Node. |
| D | Official Node with unchanged project arguments, no portable preparation or inspection for its rows. The deadline is retained. A timeout bracketed by the capture-start marker and missing completion is reported as compatible with the pipe limitation, not as proof of its cause. This diagnostic is in the kit, not the production MCP. |

The generated projects cover `node:test` with and without captured subprocesses, default `spawnSync` stdin/stdout/stderr, two npm scenarios, Jest workers, Vitest forks, Git captured by Node and Git as a direct non-Node command. Two multi-file controls distinguish a state leak that should fail from a hidden dependency that must not pass. They also run outside LPAC as semantic controls.

Collect `report.json` and `processes.jsonl` from the printed temp directory. The report retains each exit code, literal diagnostic, bounded output, elapsed time and the native receipt when available. Controls include an unsigned harmless executable, an intentional timeout and an existing host canary that must be readable and writable on the host and denied in LPAC. The kit also reuses the suite's C# pipe probe to distinguish Win32 `ACCESS_DENIED` on global pipes from success under `LOCAL`, if the probe is allowed to load. The child in the job control confirms it executed before the host checks for its disappearance. The network control compares the same reachable host TCP listener with capability off and on. A timeout, connection refusal, or failure even with capability on is not proof of general LAN/internet isolation; report the scope and exact error. The network-enabled control uses only the synthetic project and the temporary listener.

Record Smart App Control notifications separately: UTC time, dialog text and affected executable, or state explicitly that none were observed. A launched PID, signature result, and Code Integrity denial are distinct evidence. The process sampler may miss short-lived executables; the helper spawn records, native receipts and Code Integrity XML supplement it. A disabled or inaccessible event channel, a blocked unsigned control without corroboration, or a controller block before the project starts must not count as a passing compatibility or isolation result. Keep the report local until paths and event details have been reviewed.

## WSL2 and MXC probes

Run these on the user Windows machine, in a standard-user terminal with Smart App Control On. The GitHub runner results for the LPAC matrix cannot stand in for these probes.

**WSL2 + Bubblewrap:** Requires an existing WSL2 distribution and ordinary Linux user, Node 24/npm, and Bubblewrap able to create the required namespaces without elevation. Record `wsl.exe --version`, `wsl.exe --list --verbose`, the signature of the actual `wsl.exe` used, Smart App Control notifications, and Code Integrity events in the test window. Place a disposable checkout on the distribution's Linux filesystem, then from PowerShell:

```powershell
wsl.exe -d <Distribution> --cd <LinuxCheckout> -- bash -lc 'npm ci && npm run build && node tests/windows-runtime-research/wsl.mjs'
```

The report includes a positive host-access control, deny/no-deny TCP runs, file denials plus a writable inside file, a child that confirms it ran before cleanup, the Bubblewrap process-reaping receipt, captured subprocess and timeout. These are Linux workload results; they do not certify execution of native Windows projects. Do not install system features or change distribution policy to get a passing result.

**MXC preferred comparison:** In a disposable checkout in a non-elevated Windows PowerShell with Smart App Control On, use official Node 24 x64 with adjacent npm and Git for Windows on `PATH`:

```powershell
$sdk = Join-Path $env:TEMP ('mxc-matrix-sdk-' + [guid]::NewGuid().ToString('N'))
npm.cmd ci
npm.cmd run build
npm.cmd install --prefix $sdk --ignore-scripts --no-audit --no-fund --save-exact @microsoft/mxc-sdk@1.1.0
node .\tests\windows-runtime-research\mxc.mjs $sdk --sac-enforced
```

For the full WSLC comparison, add the path to the `node-wslc.tar` artifact from the same Windows research run as the final argument. Verify it against the accompanying `node-wslc.tar.sha256` before use. The workflow builds this archive from the official `linux/amd64` Node `24.22.3-bookworm` image pinned by digest and saves it under the tag `node:24.22.3-bookworm`. Without a tar the kit tries a pinned registry pull when WSLC is available; a cache miss in the network-denied profile will block those cases. The kit does not install or update WSL. Linux and Windows npm addons are prepared separately; the workload matrix uses denied networking after preparation. The reference may be blocked under Smart App Control; its outcome is reported independently of the two SDK backends.

Collect the printed `report.json` and the SDK lockfile beside it. The report contains host edition/build/SAC, standalone executable and SDK discovery results, Authenticode for executable and DLL assets, per-backend outcomes and literal errors, elapsed times, and Code Integrity records correlated by time. Record any Smart App Control notifications with UTC time and target image separately. The TLS control uses the same IPv4 and server name in the host and each backend with networking on/off; the denied run is inconclusive unless that backend also completes a certificate-validated handshake with networking enabled. The detached tree control uses live child/grandchild PIDs inside the workload and time-bounded survivor markers on the granted copy, also usable in a guest PID namespace. A canary denial is evidence about that path, not general filesystem equivalence. Compare the explicitly denied and unlisted canaries independently.

In addition to the original `git --version` and Node-to-Git capture cases, `git-project` runs Git directly in a disposable repository and verifies the hash and persisted object for a fixture file. WSLC uses Linux runtimes from the official Node image; its results cover Linux workloads.

### Isolation controls

Add `--adversarial` before the optional image tar to run the isolation suite instead of the compatibility matrix:

```powershell
node .\tests\windows-runtime-research\mxc.mjs $sdk --sac-enforced --adversarial $image
```

The suite creates unique, synthetic canaries and runs the same probes on the host and in each available backend. It grants `ALL APPLICATION PACKAGES` read access only on selected throwaway directories and their canaries. If the current account cannot create a canary (for example under `Program Files`, `Windows` or `HKLM`), the host setup records the literal error and the result gives no credit for that case. Never run these scripts from a project supplied by an untrusted party.

The suite covers profile locations, an optional secondary fixed drive, two registry hives, a parent environment variable, out-of-copy and host-temp writes, a synthetic NTFS alternate stream, a junction to a canary, private pipe and loopback listeners, and a detached child and grandchild. Process enumeration and the handle check target only a disposable peer launched by the suite. The registry, pipe and peer probes are Windows-only. On Windows the host reads the live fixture's token with query-only access; WSLC reports the Linux workload's identity, capability masks and seccomp mode. The host runs the same detached workload and checks both survival markers as the positive control. If a backend rejects the whole launch or a query tool fails, the report retains the diagnostic without counting it as a demonstrated denial. `canary-cleanup` records deletion and listener cleanup.

For ProcessContainer, the report lists the exact requested UI policy and its change from default: Win32k syscalls are available for console startup, with clipboard and input injection denied, job-scoped USER handles and atoms, and desktop/system controls and IME still denied. This does not create a private desktop or window station. The suite does not query the user's clipboard or unrelated windows.

`enumeratePaths` permits listing, so the kit leaves it unset and adds no read grant on parent directories. The ancestor checks record metadata access, successful listing (including whether the synthetic filename was visible), and whether a disposable file could be read. No names other than the canary are reported. In directories where the host cannot create a canary, the content control is unavailable. `launch` and `node-script-startup` distinguish starting Node from loading a file. The ProcessContainer policy probe runs the same isolation fixture inline so an entry-point path error does not prevent collecting its independent measurements; this is not a compatibility pass for Node file scripts.

The LPAC reference is marked unavailable if portable preparation or the reference launch throws. The original diagnostic and any correlated Code Integrity event for the inspector are preserved.

### ProcessContainer: task copy at the volume root

Run `node .\tests\windows-runtime-research\mxc.mjs $sdk --sac-enforced --root-copy` from the checkout. This local-only mode tests ProcessContainer. It creates a unique `bg-tasks-*` directory directly under the Windows system drive, then creates disposable work copies beneath it. It requests `enumeratePaths` only for that drive root and the unique task parent, keeping the copy itself writable. If creation fails, the report records the error and the inline baseline continues from the usual temporary area; no automatic retry on another volume. A dedicated non-sensitive data volume with a writable root is a candidate for a separate run.

`node-script-startup` gates the complete compatibility matrix in that location. `root-copy-isolation` measures the effect of the added enumeration policy, including names returned for the volume root, task parent and task copy, and whether synthetic files under the user profile can be listed or read. Names in the profile are not printed. Keep that report local: it contains actual volume-root entries. The baseline uses inline Node for file canaries, the paired certificate-validated TLS test, detached descendants and timeout, independently of the script result. The kit removes the unique task parent at the end.

### ProcessContainer: virtual drive, without parent enumeration

Run `node .\tests\windows-runtime-research\mxc.mjs $sdk --sac-enforced --virtual-copy` without elevation. Each workload gets a temporary DOS alias for just its disposable copy. The SDK grant names the physical copy, the workload gets the alias as its working directory, and `enumeratePaths` is omitted. The kit checks the target's identity and removes only its own alias. It only proceeds to the file-based canaries and compatibility matrix when the official Node starts a script and reports the alias as its working directory. No existing drive letter or ACL is modified by creating the alias.

`profile-acl-summary` scans only ACL metadata of the real profile, before creating canaries. It counts files and directories that have an applicable allow ACE with `ReadData/ListDirectory` for each package SID, including inherited ACEs. These are counts of grants on the ACL, not effective-access decisions. Reparse points are skipped; unreadable ACLs and directories are counted. The report includes first-level directory names and a pooled profile-root row, with no filenames.

For Kaspersky correlation, save a local `kaspersky-blocks.json` array of blocking records transcribed from the product report. Each record has `utc` (ISO 8601 ending in `Z`), `detection` (the reported detection string) and `path` (the reported target or initiating fixture path). Run `node .\tests\windows-runtime-research\correlate-kaspersky.mjs <report.json> <kaspersky-blocks.json>`. It writes `report.kaspersky.json` beside the original. Only `spawn EPERM` with a block matching the time and fixture path is classified `antivirus-interference`; time-only matches remain possible interference. No detection data is transmitted.

The MXC release describes required diagnostic telemetry for eligible Windows builds, independently of the workload's network-deny policy. The kit neither changes system security policies nor modifies official bridge state.
