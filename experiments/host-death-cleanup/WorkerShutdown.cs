// A host-side experiment. Only handles obtained at launch authorize a stop.
// Keep the job open through verification. Last-handle close is the crash
// fallback, not the evidence that authorizes the next launch.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

static partial class WorkerJobs {
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint PageFaults, TotalProcesses, ActiveProcesses, Terminated;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(SafeFileHandle job, int infoClass,
        out Accounting info, int size, IntPtr returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint exitCode);

    const uint TerminatedByOwner = 73;
    const int VerifyMs = 5000;

    static uint Active(SafeFileHandle job) {
        const int BasicAccounting = 1;
        Accounting counters;
        if (!QueryInformationJobObject(job, BasicAccounting, out counters,
            Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) {
            throw new Win32Exception();
        }
        return counters.ActiveProcesses;
    }

    static bool Exited(SafeFileHandle process, uint milliseconds) {
        uint result = WaitForSingleObject(process, milliseconds);
        if (result == Timeout) { return false; }
        if (result != 0) { throw new Win32Exception(); }
        return true;
    }

    // The root may already be gone, with descendants still in the job.
    // No helper process (or free process slot) is needed to finish cleanup.
    static uint Drain(SafeFileHandle job, SafeFileHandle root, string phase) {
        var clock = Stopwatch.StartNew();
        uint before = Active(job);
        if (before != 0 && !TerminateJobObject(job, TerminatedByOwner)) {
            throw new Win32Exception();
        }
        for (;;) {
            bool exited = Exited(root, 0);
            uint after = Active(job);
            if (clock.ElapsedMilliseconds >= VerifyMs) {
                throw new TimeoutException("Worker cleanup unconfirmed");
            }
            if (exited && after == 0) {
                uint code = ExitCode(root, 0);
                Console.WriteLine("empty " + phase + " " + code + " " + before + " " + after);
                return code;
            }
            Thread.Sleep(10);
        }
    }

    // EOF, a pre-request exit and an invalid transition are distinct. None
    // of them grants permission to start work in a new process.
    static string Request(SafeFileHandle root) {
        var clock = Stopwatch.StartNew();
        for (;;) {
            var input = Task.Run(() => Console.ReadLine());
            for (;;) {
                bool read = input.Wait(50);
                if (Exited(root, 0)) { return "early-exit"; }
                if (clock.ElapsedMilliseconds >= 75000) {
                    throw new TimeoutException("Observer did not request shutdown");
                }
                if (read) { break; }
            }
            if (input.Result == null) { return "abandoned"; }
            if (input.Result == "stop" || input.Result == "stop-short") { return input.Result; }
            Console.WriteLine("refused");
        }
    }

    static string Stop(SafeFileHandle root, string request) {
        if (request != "stop" && request != "stop-short") { return request; }
        // A scratch-file barrier stands in for the application's shutdown
        // channel. No worker-provided marker can declare its job empty.
        var dir = Environment.GetEnvironmentVariable("OAR_HOST_DEATH_DIR");
        using (File.Open(Path.Combine(dir, "stop"), FileMode.CreateNew, FileAccess.Write)) {}
        uint grace = request == "stop-short" ? 1500u : 20000u;
        return Exited(root, grace) ? "exited" : "deadline";
    }

    // Run a fresh probe, never a replay of a prompt from the old session.
    static int Replace(string node, SafeFileHandle parent, SafeFileHandle previous) {
        // A queued command from before verification cannot acknowledge this
        // particular observation. Correlation only, not authentication.
        var ticket = Guid.NewGuid().ToString("N");
        Console.WriteLine("verified " + ticket);
        var input = Task.Run(() => Console.ReadLine());
        if (!input.Wait(30000)) { throw new TimeoutException("Missing observer decision"); }
        if (input.Result == null) { return 3; }
        if (input.Result != "replace " + ticket) { return 2; }
        if (Active(previous) != 0) { throw new Exception("Previous job still occupied"); }
        using (var next = WindowsHost.NewJob())
        using (var root = Start(next, node, "--import tsx experiments/host-death-cleanup/replacement.ts")) {
            RequireMembership(root, previous, false);
            RequireMembership(root, parent, true);
            RequireMembership(root, next, true);
            bool exited = Exited(root, 30000);
            uint code = Drain(next, root, "replacement");
            if (!exited || code != 0) { throw new Exception("Replacement failed"); }
            return 0;
        }
    }

    internal static int Shutdown(string node) {
        using (var parent = WindowsHost.Enclose(32))
        using (var job = WindowsHost.NewJob())
        using (var root = Start(job, node, Worker + "left")) {
            RequireMembership(root, job, true);
            RequireMembership(root, parent, true);
            Console.WriteLine("admitted");
            string phase = Stop(root, Request(root));
            uint code = Drain(job, root, phase);
            switch (phase) {
                case "early-exit": return 4;
                case "abandoned": return 3;
                case "exited":
                    if (code != 0) { return 4; }
                    break;
                case "deadline": break;
                default: throw new Exception("Unknown shutdown phase");
            }
            return Replace(node, parent, job);
        }
    }
}
