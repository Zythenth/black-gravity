$ErrorActionPreference = 'Stop'

# The gate does not start the test until it has joined this job. Breakaway
# is disabled and the controller's last handle kills the job on pipe EOF.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class TestJob {
#pragma warning disable 0649 // These fields are populated by Windows interop.
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
#pragma warning restore 0649

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits value, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting value, int size, IntPtr length);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    static extern bool QueryProcessIds(IntPtr job, int kind, IntPtr value, int size, IntPtr length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);

    static bool TryGetStartTime(IntPtr process, out long start) {
        long created, exited, kernel, user;
        start = 0;
        if (!GetProcessTimes(process, out created, out exited, out kernel, out user))
            return false;
        start = created / 10000L - 11644473600000L;
        return start > 0;
    }

    public static IntPtr Create(int pid, long start) {
        // Process.Handle pins the exact, still-blocked Windows worker.
        using (var process = System.Diagnostics.Process.GetProcessById(pid)) {
            var handle = process.Handle;
            long observedStart;
            if (!TryGetStartTime(handle, out observedStart) || observedStart != start || process.HasExited)
                throw new InvalidOperationException("Worker identity changed before job assignment");
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
            try {
                var limits = new Limits { Flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))) ||
                    !AssignProcessToJobObject(job, handle)) throw new Win32Exception();
                return job;
            } catch {
                CloseHandle(job);
                throw;
            }
        }
    }

    public static uint Count(IntPtr job) {
        Accounting value;
        if (!QueryInformationJobObject(job, 1, out value, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
            throw new Win32Exception();
        return value.ActiveProcesses;
    }

    public static string Members(IntPtr job) {
        const int headerSize = 2 * sizeof(uint); // JOBOBJECT_BASIC_PROCESS_ID_LIST
        int capacity = Math.Max(1, checked((int)Count(job)));
        while (true) {
            int size = checked(headerSize + capacity * IntPtr.Size);
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                Marshal.WriteInt32(buffer, 0);
                if (!QueryProcessIds(job, 3, buffer, size, IntPtr.Zero)) { // JobObjectBasicProcessIdList
                    int error = Marshal.GetLastWin32Error();
                    if (error != 234) throw new Win32Exception(error); // ERROR_MORE_DATA
                    int required = Marshal.ReadInt32(buffer);
                    if (required <= capacity) throw new Win32Exception(error);
                    capacity = required;
                    continue;
                }
                int listed = Marshal.ReadInt32(buffer, sizeof(uint));
                if (listed < 0 || listed > capacity || listed != Marshal.ReadInt32(buffer))
                    throw new InvalidOperationException("Incomplete Windows test job member list");
                var identities = new List<string>();
                for (int i = 0; i < listed; i++) {
                    int pid = checked((int)Marshal.ReadIntPtr(buffer, headerSize + i * IntPtr.Size).ToInt64());
                    var process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
                    if (process == IntPtr.Zero) continue;
                    try {
                        bool member;
                        long start;
                        // Check membership on the same handle used to read the start time.
                        if (IsProcessInJob(process, job, out member) && member &&
                            TryGetStartTime(process, out start))
                            identities.Add(pid + ":" + start);
                    } finally {
                        CloseHandle(process);
                    }
                }
                string state = identities.Count == listed ? "complete" : "partial";
                return identities.Count == 0 ? state : state + " " + string.Join(" ", identities);
            } finally {
                Marshal.FreeHGlobal(buffer);
            }
        }
    }

    public static void Stop(IntPtr job) {
        if (!TerminateJobObject(job, 1)) throw new Win32Exception();
    }
}
'@

$jobs = @{}
try {
    [Console]::WriteLine('ready')
    while ($null -ne ($line = [Console]::ReadLine())) {
        $frame = [regex]::Match($line, '\A([1-9][0-9]*) ([1-9][0-9]*) (create|check|members|stop|finish|discard)( ([1-9][0-9]*) ([1-9][0-9]*))?\z')
        if (!$frame.Success) { throw 'Invalid test job control request' }
        $id, $key, $command = $frame.Groups[1].Value, $frame.Groups[2].Value, $frame.Groups[3].Value
        if (($command -eq 'create') -ne $frame.Groups[4].Success) { throw 'Invalid test job control arguments' }
        $reply = 'ok'
        try {
            if ($command -eq 'create') {
                if ($jobs.ContainsKey($key)) { throw 'Test job already exists' }
                $jobs[$key] = [TestJob]::Create([int]$frame.Groups[5].Value, [long]$frame.Groups[6].Value)
            } else {
                if (!$jobs.ContainsKey($key)) { throw 'Unknown test job' }
                $job = $jobs[$key]
                switch ($command) {
                    'check' {
                        $reply = if ([TestJob]::Count($job) -eq 0) { 'empty' } else { 'busy' }
                    }
                    'members' { $reply = [TestJob]::Members($job) }
                    'stop' { [TestJob]::Stop($job) }
                    { $_ -in 'finish', 'discard' } {
                        if ($command -eq 'finish' -and [TestJob]::Count($job) -ne 0) {
                            throw 'Cannot release an active test job with finish'
                        }
                        if (![TestJob]::CloseHandle($job)) { throw 'Could not close the test job handle' }
                        $jobs.Remove($key)
                    }
                }
            }
        } catch {
            [Console]::Error.WriteLine("Test job $key $($command): $($_.Exception.Message)")
            $reply = 'error'
        }
        [Console]::WriteLine("$id $key $command $reply")
    }
} finally {
    $closeFailed = $false
    foreach ($job in $jobs.Values) {
        if (![TestJob]::CloseHandle($job)) { $closeFailed = $true }
    }
    if ($closeFailed) { throw 'Could not close all Windows test job handles' }
}
