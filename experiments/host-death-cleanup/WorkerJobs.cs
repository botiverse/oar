// A dedicated Windows worker belongs to its job from the first instruction.
// Only the supervisor owns the job handle. No worker inherits it.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

static partial class WorkerJobs {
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
    internal static int Pair(string node, SafeFileHandle parent = null) {
        using (var left = WindowsHost.NewJob())
        using (var right = WindowsHost.NewJob())
        using (var a = Start(left, node, Worker + "left"))
        using (var b = Start(right, node, Worker + "right")) {
            RequireMembership(a, left, true);
            RequireMembership(a, right, false);
            RequireMembership(b, right, true);
            RequireMembership(b, left, false);
            if (parent != null) {
                RequireMembership(a, parent, true);
                RequireMembership(b, parent, true);
            }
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

    // Only a failed CreateProcessW while the occupant is still running is
    // a valid refusal. Attribute setup failures must surface separately.
    static void ExpectRefusal(SafeFileHandle job, SafeFileHandle occupant, string node, string arguments) {
        try {
            using (var unexpected = Start(job, node, arguments)) {
                throw new Exception("Process admitted despite exhausted quota");
            }
        } catch (LaunchFailure failure) {
            if (WaitForSingleObject(occupant, 0) != Timeout) { throw new Exception("Slot expired before admission"); }
            Console.WriteLine("refused " + failure.NativeErrorCode);
        }
    }

    internal static int CheckCapacity(string node) {
        using (var job = WindowsHost.NewJob(1))
        using (var slot = Start(job, typeof(WorkerJobs).Assembly.Location, "slot")) {
            RequireMembership(slot, job, true);
            ExpectRefusal(job, slot, node, Worker + "left");
            return 0;
        }
    }

    static uint ExitCode(SafeFileHandle process, uint timeout) {
        uint wait = WaitForSingleObject(process, timeout);
        if (wait == Timeout) { throw new TimeoutException("Child did not exit"); }
        uint code;
        if (wait != 0 || !GetExitCodeProcess(process, out code)) { throw new Win32Exception(); }
        return code;
    }

    // Two slots across the whole hierarchy. The supervisor consumes one.
    // Both nested jobs are unlimited. An unrelated sibling fills the other
    // slot until we explicitly release its job.
    const string Probe = "experiments/host-death-cleanup/admission.ts";
    internal static int CheckEnclosing(string node) {
        using (var parent = WindowsHost.Enclose(2))
        using (var target = WindowsHost.NewJob())
        using (var sibling = WindowsHost.NewJob())
        using (var slot = Start(sibling, typeof(WorkerJobs).Assembly.Location, "slot")) {
            RequireMembership(slot, parent, true);
            RequireMembership(slot, sibling, true);
            RequireMembership(slot, target, false);
            ExpectRefusal(target, slot, node, Probe);
            sibling.Dispose();
            ExitCode(slot, 5000);
            // Deliberate positive control with the same image, attributes
            // and job. Never retry outside the original hierarchy.
            return Admit(parent, target, node);
        }
    }

    internal static int CheckHeadroom(string node) {
        using (var parent = WindowsHost.Enclose(3))
        using (var target = WindowsHost.NewJob()) {
            return Admit(parent, target, node);
        }
    }

    static int Admit(SafeFileHandle parent, SafeFileHandle target, string node) {
        using (var accepted = Start(target, node, Probe)) {
            RequireMembership(accepted, parent, true);
            RequireMembership(accepted, target, true);
            if (ExitCode(accepted, 15000) != 0) { throw new Exception("Admission probe failed"); }
            Console.WriteLine("admitted");
            return 0;
        }
    }

    // Both in-process sessions and the application's own child share one
    // job. The observer checks their lifetimes before closing this job.
    internal static int Desktop(string node) {
        using (var parent = WindowsHost.Enclose(32))
        using (var target = WindowsHost.NewJob())
        using (var desktop = Start(target, node, "--import tsx experiments/host-death-cleanup/desktop.ts")) {
            RequireMembership(desktop, parent, true);
            RequireMembership(desktop, target, true);
            Console.WriteLine("admitted");
            uint code = ExitCode(desktop, 90000);
            Console.WriteLine("exit " + code);
            return 0;
        }
    }
}
