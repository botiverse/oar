// Windows-only experiment. The supervisor owns exactly one child, never an
// existing process or the test runner. No PID from a file is a kill target.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

class WindowsHost {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref ExtendedLimits limits, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    const int JobObjectExtendedLimitInformation = 9;
    const uint KillOnJobClose = 0x2000;

    // One anonymous, non-inheritable handle. The nested libuv jobs still work,
    // but this outer job grants neither automatic nor explicit breakaway.
    static SafeFileHandle NewJob() {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job.IsInvalid) { throw new Win32Exception(); }
        var limits = new ExtendedLimits();
        limits.Basic.Flags = KillOnJobClose;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits))) {
            var error = new Win32Exception();
            job.Dispose();
            throw error;
        }
        return job;
    }

    static int Main(string[] args) {
        if (args.Length != 2 || (args[0] != "outer" && args[0] != "default")) { return 2; }
        try { return Run(args[0], args[1]); }
        catch (Exception failure) {
            Console.Error.WriteLine("Windows host experiment: " + failure.Message);
            return 1;
        }
    }

    static int Run(string mode, string node) {
        var start = new ProcessStartInfo(node, "--import tsx experiments/host-death-cleanup/host.ts") {
            CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true
        };
        using (var job = mode == "outer" ? NewJob() : null)
        using (var host = Process.Start(start)) {
            try {
                // The gated host cannot open a session until assignment succeeds.
                if (job != null && !AssignProcessToJobObject(job, host.Handle)) { throw new Win32Exception(); }
                host.StandardInput.WriteLine("open");
                // Release the job promptly if the host dies during startup,
                // even while the observer is still waiting for its report.
                var request = Task.Run(() => Console.ReadLine());
                while (!request.Wait(100)) {
                    if (host.HasExited) { throw new Exception("Host exited before the stop request"); }
                }
                string action = request.Result;
                if (action == "crash") {
                    if (host.HasExited) { throw new Exception("Host exited before the kill"); }
                    host.Kill();  // Terminate only the host. Never use a tree kill.
                    if (!host.WaitForExit(10000) || host.ExitCode == 0) { throw new Exception("Expected abrupt exit"); }
                } else if (action == "dispose") {
                    host.StandardInput.WriteLine("dispose");
                    host.StandardInput.Close();
                    if (!host.WaitForExit(30000) || host.ExitCode != 0) { throw new Exception("Host did not dispose cleanly"); }
                } else {
                    // Observer EOF is an abandoned run. Cleanup must still
                    // happen, but its exit code cannot certify a measurement.
                    return action == null ? 3 : 2;
                }
                return 0;
            } finally {
                if (!host.HasExited) { host.Kill(); host.WaitForExit(5000); }
            }
        }
    }
}
