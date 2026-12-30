// Windows-only experiment. The supervisor owns only processes it starts.
// No PID from a file is a kill target.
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
    internal static SafeFileHandle NewJob(uint limit = 0) {
        return CreateJob(KillOnJobClose, limit);
    }

    // Model a site policy on this disposable supervisor only. The enclosing
    // job must not clean up on close or mask a missing inner job release.
    internal static SafeFileHandle Enclose(uint limit) {
        var parent = CreateJob(0, limit);
        using (var self = Process.GetCurrentProcess()) {
            if (AssignProcessToJobObject(parent, self.Handle)) { return parent; }
            var error = new Win32Exception();
            parent.Dispose();
            throw error;
        }
    }

    static SafeFileHandle CreateJob(uint flags, uint limit) {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job.IsInvalid) { throw new Win32Exception(); }
        var limits = new ExtendedLimits();
        limits.Basic.Flags = flags;
        if (limit != 0) {
            const uint LimitActiveProcesses = 8;
            limits.Basic.Flags |= LimitActiveProcesses;
            limits.Basic.ActiveProcesses = limit;
        }
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits))) {
            var error = new Win32Exception();
            job.Dispose();
            throw error;
        }
        return job;
    }

    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "slot") {
            System.Threading.Thread.Sleep(30000);
            return 0;
        }
        if (args.Length != 2) { return 2; }
        try {
            switch (args[0]) {
                case "shutdown": return WorkerJobs.Shutdown(args[1]);
                case "pair": return WorkerJobs.Pair(args[1]);
                case "enclosed-pair":
                    using (var parent = Enclose(32)) { return WorkerJobs.Pair(args[1], parent); }
                case "capacity": return WorkerJobs.CheckCapacity(args[1]);
                case "enclosing": return WorkerJobs.CheckEnclosing(args[1]);
                case "headroom": return WorkerJobs.CheckHeadroom(args[1]);
                case "desktop": return WorkerJobs.Desktop(args[1]);
                case "default":
                case "outer": return Run(args[0], args[1]);
                default: return 2;
            }
        }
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
