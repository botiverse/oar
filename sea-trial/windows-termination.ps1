# Keep potentially blocking tree termination off the monitor's main thread.
# This helper is also invoked directly by the fault-injection regression.
function Exit-TimedOutCommand {
    param(
        [Parameter(Mandatory)][System.Diagnostics.Process]$Child,
        [Parameter(Mandatory)][scriptblock]$Record,
        [scriptblock]$Terminate = { param($Target) $Target.Kill($true) },
        [object[]]$TerminationArguments = @()
    )
    $targetId = $Child.Id
    & $Record @{ kind = 'termination_start'; pid = $targetId }
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        # Run the script in its own runspace, passing the live Process and any
        # fixture arguments as objects. A failed Kill must surface at EndInvoke.
        $worker = [powershell]::Create()
        [void]$worker.AddScript('$ErrorActionPreference = "Stop"').AddStatement()
        [void]$worker.AddScript($Terminate.ToString()).AddArgument($Child)
        foreach ($argument in $TerminationArguments) { [void]$worker.AddArgument($argument) }
        $termination = $worker.BeginInvoke()
        $waitMs = [int][Math]::Max(0, 10000 - $timer.ElapsedMilliseconds)
        if ($termination.AsyncWaitHandle.WaitOne($waitMs)) {
            [void]$worker.EndInvoke($termination)
            # A returned Kill does not establish root or descendant exit.
            & $Record @{ kind = 'termination_returned'; pid = $targetId; elapsedMs = $timer.ElapsedMilliseconds }
            $remainingMs = [int][Math]::Max(0, 10000 - $timer.ElapsedMilliseconds)
            $rootWaitMs = [Math]::Min(5000, $remainingMs)
            $rootExited = $Child.WaitForExit($rootWaitMs)
            & $Record @{ kind = 'termination_wait_returned'; pid = $targetId; rootExited = $rootExited; timeoutMs = $rootWaitMs }
        } else {
            & $Record @{ kind = 'termination_unreturned'; pid = $targetId; elapsedMs = $timer.ElapsedMilliseconds; timeoutMs = 10000 }
        }
    } catch {
        & $Record @{ kind = 'termination_error'; pid = $targetId; errorType = $_.Exception.GetBaseException().GetType().Name; elapsedMs = $timer.ElapsedMilliseconds }
    }
    & $Record @{ kind = 'stage_exit'; pid = $targetId; exitCode = 124 }
    # Do not sample CIM, dispose the shared Process, or join a blocked worker here.
    # Each checkpoint has already flushed; residual processes belong to runner cleanup.
    [Environment]::Exit(124)
}
