# Keep each group visible in the GitHub jobs API even when no log is uploaded.
param(
    [Parameter(Mandatory)][ValidateSet('rpc', 'pi', 'mcp', 'shared')][string]$Group,
    [switch]$ListOnly
)
$ErrorActionPreference = 'Stop'

# Partition all vendor files through one shared definition; vitest.config.ts
# reads OAR_PI_RPC_VENDOR_GROUP directly so Windows cmd.exe never receives an
# O(N) file list on the pnpm/vitest command line.
$files = @(& node (Join-Path $PSScriptRoot 'pi-rpc-vendor-groups.ts') $Group)
if ($LASTEXITCODE -ne 0 -or $files.Count -eq 0) { throw "No vendor files in group $Group" }
if ($ListOnly) { $files; return }

$runDirectory = if ($env:OAR_TRIAL_RUN_DIR) { $env:OAR_TRIAL_RUN_DIR } else { Join-Path $PSScriptRoot '../oar-trial-run' }
$previousDiagnostics = $env:OAR_PI_RPC_DIAGNOSTICS
$previousVendorGroup = $env:OAR_PI_RPC_VENDOR_GROUP
try {
    $env:OAR_PI_RPC_DIAGNOSTICS = Join-Path $runDirectory "pi-rpc-diagnostics/$Group"
    $env:OAR_PI_RPC_VENDOR_GROUP = $Group
    [void][System.IO.Directory]::CreateDirectory($env:OAR_PI_RPC_DIAGNOSTICS)
    Write-Host "Pi RPC vendor group ${Group}: $($files -join ', ')"
    $command = 'pnpm vitest run 2>&1 | Tee-Object -FilePath "$env:OAR_PI_RPC_DIAGNOSTICS/vitest.log"'
    & (Join-Path $PSScriptRoot 'windows-resources.ps1') -Stage "vendor-$Group" -ActiveTestsPath "$env:OAR_PI_RPC_DIAGNOSTICS/active-tests.json" -CaseTimeoutSeconds 180 -CommandTimeoutSeconds 300 -Command $command
    $code = $LASTEXITCODE
} finally {
    $env:OAR_PI_RPC_DIAGNOSTICS = $previousDiagnostics
    $env:OAR_PI_RPC_VENDOR_GROUP = $previousVendorGroup
}
exit $code
