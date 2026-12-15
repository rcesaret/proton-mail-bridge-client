# Exercise only the install helpers in a disposable profile. Never invoke
# an install action, real Startup directory, credential prompt or live broker.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$scripts = (Resolve-Path (Join-Path $PSScriptRoot '..\..\scripts')).Path
. (Join-Path $scripts 'OwnerStore.ps1')
$scriptFile = Join-Path $scripts 'Mail-Access.ps1'
$tokens = $parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptFile,[ref]$tokens,[ref]$parseErrors)
if ($parseErrors.Count) { throw 'Invalid launcher' }
$expected = @('Get-SourceHash','Assert-MailFiles','Install-MailRuntime','Test-MailRunning','Stop-MailRuntime')
foreach ($fn in $ast.EndBlock.Statements) {
    if ($fn -is [Management.Automation.Language.FunctionDefinitionAst] -and $fn.Name -in $expected) {
        $text = $fn.Extent.Text.Replace('$PSScriptRoot','$scripts')
        . ([scriptblock]::Create($text))
    }
}
$base = Join-Path ([IO.Path]::GetTempPath()) ('install-test-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($base)
function Get-OwnerStoreBase { return $script:base }
try {
    $root = Initialize-OwnerStoreDirectory
    $files = @{}
    foreach ($file in 'Mail-Access.ps1','Mail-Broker.ps1','Mail-Consent.ps1','OwnerStore.ps1',
            'mail_actions.py','mail_compose.py','mail_common.py','mail_read.py','mail_worker.py') {
        $files[$file] = Get-SourceHash (Join-Path $scripts $file)
    }
    $install = Join-Path $root ('Runtime-' + $files['Mail-Access.ps1'])
    $descriptor = Join-Path $root 'mail.session'
    Install-MailRuntime
    Install-MailRuntime
    foreach ($file in $files.Keys) {
        if (-not (Test-OwnerStoreFile (Join-Path $install $file))) { throw 'Unprotected runtime' }
    }
    if (Test-MailRunning) { throw 'Unexpected service' }
    Stop-MailRuntime
    $locked = [IO.File]::Open((Join-Path $root 'mail.lock'),'CreateNew','ReadWrite','None')
    try { if (-not (Test-MailRunning)) { throw 'Missing service lock' } } finally { $locked.Dispose() }
    [IO.File]::AppendAllText((Join-Path $install 'mail_worker.py'),'# changed')
    $caught = $false
    try { Install-MailRuntime } catch { $caught = $true }
    if (-not $caught) { throw 'Accepted an altered runtime' }
    Write-Output 'Isolated installation passed'
} finally {
    if ((Split-Path $base -Parent) -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
        (Split-Path $base -Leaf) -notmatch '^install-test-[0-9a-f]{32}$') { throw 'Unexpected fixture directory' }
    [IO.Directory]::Delete($base,$true)
}
