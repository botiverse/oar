param(
    [Parameter(Mandatory)][ValidateSet('normal', 'unreturned', 'error', 'returned-live')][string]$Mode,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][string]$NodePath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../sea-trial/windows-termination.ps1')
$start = [System.Diagnostics.ProcessStartInfo]::new($NodePath)
$start.UseShellExecute = $false
foreach ($argument in @((Join-Path $PSScriptRoot 'windows-termination-child.ts'), $OutputDirectory)) {
    [void]$start.ArgumentList.Add($argument)
}
$target = [System.Diagnostics.Process]::Start($start)
$readyPath = Join-Path $OutputDirectory 'ready.json'
$timer = [System.Diagnostics.Stopwatch]::StartNew()
while (-not (Test-Path -LiteralPath $readyPath) -and $timer.ElapsedMilliseconds -lt 10000) { Start-Sleep -Milliseconds 25 }
if (-not (Test-Path -LiteralPath $readyPath) -or $target.HasExited) { throw 'The target must be ready and alive before termination.' }
$record = {
    param([hashtable]$Entry)
    $Entry.at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $json = $Entry | ConvertTo-Json -Compress
    [System.IO.File]::AppendAllText((Join-Path $OutputDirectory 'records.jsonl'), "$json`n")
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}
if ($Mode -eq 'normal') { Exit-TimedOutCommand -Child $target -Record $record }
else {
    $fault = {
        param($Target, $Mode, $Entered)
        if ($Target.HasExited) { throw 'The target must still be alive.' }
        [System.IO.File]::WriteAllText($Entered, $Target.Id.ToString())
        if ($Mode -eq 'unreturned') { [System.Threading.Thread]::Sleep([System.Threading.Timeout]::Infinite) }
        if ($Mode -eq 'returned-live') { [System.Threading.Thread]::Sleep(8000); return }
        throw [System.InvalidOperationException]::new('Synthetic termination failure.')
    }
    Exit-TimedOutCommand -Child $target -Record $record -Terminate $fault -TerminationArguments @($Mode, (Join-Path $OutputDirectory 'entered.txt'))
}
throw 'The timed-out monitor must not return.'
