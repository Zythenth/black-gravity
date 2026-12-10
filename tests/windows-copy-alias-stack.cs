using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

internal static class CopyAliasStack
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true, EntryPoint = "DefineDosDeviceW")]
    private static extern bool DefineDosDevice(uint flags, string name, string target);

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint Low;
        public int High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenStatistics
    {
        public Luid TokenId;
        public Luid AuthenticationId;
        public long ExpirationTime;
        public int TokenType;
        public int ImpersonationLevel;
        public uint DynamicCharged, DynamicAvailable, GroupCount, PrivilegeCount;
        public Luid ModifiedId;
    }

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass,
        out TokenStatistics statistics, int size, out int returned);

    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "authentication-id")
        {
            const int TokenStatisticsClass = 10;
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query))
            {
                TokenStatistics statistics;
                int returned;
                int size = Marshal.SizeOf(typeof(TokenStatistics));
                if (!GetTokenInformation(identity.Token, TokenStatisticsClass, out statistics, size, out returned)
                    || returned != size) return 1;
                Luid luid = statistics.AuthenticationId;
                Console.WriteLine("{0:x}:0x{1:x}", luid.High, luid.Low);
                return 0;
            }
        }

        if (args.Length != 3 || (args[0] != "push" && args[0] != "remove-exact") ||
            !System.Text.RegularExpressions.Regex.IsMatch(args[1], "^[D-Z]:$")) return 2;
        const uint RawTarget = 0x1, Remove = 0x2, Exact = 0x4, NoBroadcast = 0x8;
        uint flags = RawTarget | NoBroadcast;
        if (args[0] == "remove-exact") flags |= Remove | Exact;
        if (DefineDosDevice(flags, args[1], @"\??\" + args[2])) return 0;
        Console.Error.WriteLine(Marshal.GetLastWin32Error());
        return 1;
    }
}
