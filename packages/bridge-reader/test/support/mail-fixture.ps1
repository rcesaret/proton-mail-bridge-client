# Always use a new disposable profile. No real Bridge login, startup or desktop.
param([string]$Sandbox,[string]$Python,[ValidateSet('Start','Disable','Enable','Revoke')][string]$Mode)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$testRoot = [IO.Path]::GetFullPath($Sandbox)
if ((Split-Path $testRoot -Leaf) -cnotmatch '^mail-fixture-[a-zA-Z0-9_-]+$' -or
    -not (Test-Path -LiteralPath (Join-Path $testRoot 'synthetic'))) { throw 'Fixture required' }
. (Join-Path $PSScriptRoot '..\..\scripts\OwnerStore.ps1')
. (Join-Path $PSScriptRoot '..\..\scripts\Mail-Broker.ps1')
function Get-OwnerStoreBase { return $script:testRoot }
function Confirm-MailAction { return $false }
$lock = Enter-OwnerLock
try {
    if ($Mode -ne 'Start') { Set-PersistentState $Mode; return }
    if ((Get-PersistentState) -eq 'Absent') {
        $u = [Net.NetworkCredential]::new('','fixture@example.invalid').SecurePassword
        $p = [Net.NetworkCredential]::new('','canary-example').SecurePassword
        Save-OwnerStore -Persistent -Username $u -Password $p -Pin ('1'*64)
        $u.Dispose()
        $p.Dispose()
    }
} finally { $lock.Dispose() }
Start-MailListener $Python
