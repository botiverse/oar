// A dedicated Windows worker belongs to its job from the first instruction.
// Only the supervisor owns the job handle. No worker inherits it.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

static class WorkerJobs {
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);

    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string application, StringBuilder command,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
        IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo info);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool member);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(int count, IntPtr[] handles, bool waitAll, uint timeout);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeFileHandle process, uint timeout);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);

    const uint ExtendedStartupInfoPresent = 0x00080000;
    const uint CreateNoWindow = 0x08000000;
    const int JobList = 0x0002000D;
    const uint Timeout = 258;
    const int InsufficientBuffer = 122;
    const string Worker = "--import tsx experiments/host-death-cleanup/worker.ts ";

    sealed class LaunchFailure : Win32Exception {
        internal LaunchFailure(int code) : base(code) {}
    }

    // The list and the job array both have to remain valid until CreateProcessW
    // returns. Never fall back to a second launch without the attribute.
    static SafeFileHandle Start(SafeFileHandle job, string image, string arguments) {
        IntPtr size = IntPtr.Zero;
        if (InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size)
            || Marshal.GetLastWin32Error() != InsufficientBuffer || size == IntPtr.Zero) {
            throw new Win32Exception();
        }
        var list = Marshal.AllocHGlobal(size);
        try {
            if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) { throw new Win32Exception(); }
            IntPtr jobs = IntPtr.Zero;
            try {
                jobs = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(jobs, job.DangerousGetHandle());
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(JobList), jobs, new IntPtr(IntPtr.Size),
                    IntPtr.Zero, IntPtr.Zero)) { throw new Win32Exception(); }
                var startup = new StartupInfoEx();
                startup.Size = Marshal.SizeOf(startup);
                startup.Attributes = list;
                var command = new StringBuilder("\"" + image + "\" " + arguments);
                ProcessInfo info;
                if (!CreateProcessW(image, command, IntPtr.Zero, IntPtr.Zero, false,
                    ExtendedStartupInfoPresent | CreateNoWindow, IntPtr.Zero, null, ref startup, out info)) {
                    throw new LaunchFailure(Marshal.GetLastWin32Error());
                }
                using (var thread = new SafeFileHandle(info.Thread, true)) {
                    return new SafeFileHandle(info.Process, true);
                }
            } finally {
                DeleteProcThreadAttributeList(list);
                Marshal.FreeHGlobal(jobs);
                GC.KeepAlive(job);
            }
        } finally { Marshal.FreeHGlobal(list); }
    }

    static void RequireMembership(SafeFileHandle process, SafeFileHandle job, bool expected) {
        bool member;
        if (!IsProcessInJob(process, job, out member)) { throw new Win32Exception(); }
        if (member != expected) { throw new Exception("Worker job membership mismatch"); }
    }

    // A worker's exit releases only its own job. If the supervisor itself
    // dies, Windows closes both handles even though no finally can run.
    internal static int Pair(string node) {
        using (var left = WindowsHost.NewJob())
        using (var right = WindowsHost.NewJob())
        using (var a = Start(left, node, Worker + "left"))
        using (var b = Start(right, node, Worker + "right")) {
            RequireMembership(a, left, true);
            RequireMembership(a, right, false);
            RequireMembership(b, right, true);
            RequireMembership(b, left, false);
            Console.WriteLine("admitted");
            var handles = new[] { a.DangerousGetHandle(), b.DangerousGetHandle() };
            uint first = WaitForMultipleObjects(2, handles, false, 90000);
            if (first == Timeout) { throw new TimeoutException("Worker pair timed out"); }
            if (first > 1) { throw new Win32Exception(); }
            var remaining = first == 0 ? b : a;
            (first == 0 ? left : right).Dispose();
            Console.WriteLine(first == 0 ? "left released" : "right released");
            uint wait = WaitForSingleObject(remaining, 45000);
            if (wait == Timeout) { throw new TimeoutException("Remaining worker did not stop"); }
            if (wait != 0) { throw new Win32Exception(); }
            uint leftCode, rightCode;
            if (!GetExitCodeProcess(a, out leftCode) || !GetExitCodeProcess(b, out rightCode)) {
                throw new Win32Exception();
            }
            Console.WriteLine("exit " + leftCode + " " + rightCode);
            return 0;
        }
    }

    // Exercise a real OS admission failure. An idle process fills the single
    // slot. Only refusal of the next CreateProcessW is a valid observation.
    internal static int CheckCapacity(string node) {
        using (var job = WindowsHost.NewJob(true))
        using (var slot = Start(job, typeof(WorkerJobs).Assembly.Location, "slot")) {
            RequireMembership(slot, job, true);
            try {
                using (var unexpected = Start(job, node, Worker + "left")) {
                    throw new Exception("Worker admitted into a full job");
                }
            } catch (LaunchFailure failure) {
                if (WaitForSingleObject(slot, 0) != Timeout) { throw new Exception("Slot expired before admission"); }
                Console.WriteLine("refused " + failure.NativeErrorCode);
                return 0;
            }
        }
    }
}
