# Exercise only the install helpers in a disposable profile. Never invoke
# an install action, real Startup directory, credential prompt or live broker.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$scripts = (Resolve-Path (Join-Path $PSScriptRoot '..\..\scripts')).Path
. (Join-Path $scripts 'OwnerStore.ps1')
. (Join-Path $scripts 'Mail-Broker.ps1')
$scriptFile = Join-Path $scripts 'Mail-Access.ps1'
$tokens = $parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptFile,[ref]$tokens,[ref]$parseErrors)
if ($parseErrors.Count) { throw 'Invalid launcher' }
$expected = @('Get-SourceHash','Assert-MailFiles','Install-MailRuntime','Test-MailRunning','Stop-MailRuntime',
              'Set-MailStartup','Invoke-MailRefresh')
foreach ($fn in $ast.EndBlock.Statements) {
    if ($fn -is [Management.Automation.Language.FunctionDefinitionAst] -and $fn.Name -in $expected) {
        $text = $fn.Extent.Text.Replace('$PSScriptRoot','$scripts')
        if ($text -match 'GetFolderPath|Start-Process|Check-Bridge\.ps1') { throw 'Non-fixture operation' }
        . ([scriptblock]::Create($text))
    }
}
$base = Join-Path ([IO.Path]::GetTempPath()) ('install-test-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($base)
function Get-OwnerStoreBase { return $script:base }
function Get-MailStartupDirectory { return $script:base }
function Assert-RefreshRejected([string]$State, [string]$Phase) {
    $caught = $false
    try { Invoke-MailRefresh } catch { $caught = $true }
    if (-not $caught -or $script:stage -ne $Phase -or (Get-PersistentState) -ne $State -or
        [IO.File]::ReadAllText($descriptor) -cne 'running') { throw "Unsafe refresh for $State at $Phase" }
}
try {
    $root = Initialize-OwnerStoreDirectory
    $files = @{}
    foreach ($file in 'Mail-Access.ps1','Mail-Broker.ps1','Mail-Consent.ps1','OwnerStore.ps1',
            'mail_actions.py','mail_compose.py','mail_common.py','mail_read.py','mail_worker.py') {
        $files[$file] = Get-SourceHash (Join-Path $scripts $file)
    }
    $install = Join-Path $root ('Runtime-' + $files['Mail-Access.ps1'])
    $descriptor = Join-Path $root 'mail.session'
    $launcher = Join-Path $install 'Mail-Access.ps1'
    $powershellExe = Join-Path $PSHOME 'powershell.exe'
    $shortcut = Join-Path $base 'Proton Mail Agent (local).lnk'
    $record = Join-Path $root 'inbox.v2'
    $preferences = Join-Path $root 'preferences.v1'
    # The placeholder records deliberately cannot be decrypted or used for login.
    Write-PrivateFile $descriptor ([Text.Encoding]::ASCII.GetBytes('running'))
    Assert-RefreshRejected Absent REFRESH
    Write-PrivateFile $record ([Text.Encoding]::ASCII.GetBytes('stored'))
    Write-PrivateFile $preferences ([Text.Encoding]::ASCII.GetBytes('preferences'))
    Set-PersistentState Disable
    Assert-RefreshRejected Disabled REFRESH
    Set-PersistentState Enable
    if ([IO.Directory]::Exists($install) -or [IO.File]::Exists($shortcut)) { throw 'Installed without enabled access' }

    # Exercise actual .lnk parsing and saving in the disposable directory only.
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($shortcut)
    $link.TargetPath = $powershellExe
    $link.Arguments = '-Unrelated'
    $link.Save()
    Assert-RefreshRejected Enabled STARTUP
    if ([IO.Directory]::Exists($install) -or $shell.CreateShortcut($shortcut).Arguments -cne '-Unrelated') {
        throw 'Failed to preflight the startup shortcut'
    }
    $previous = Join-Path $root ('Runtime-' + ('0'*64) + '\Mail-Access.ps1')
    $link.Arguments = '-NoProfile -NonInteractive -STA -WindowStyle Hidden -File "' + $previous + '" -Action Serve'
    $link.Save()
    Invoke-MailRefresh
    $updated = $shell.CreateShortcut($shortcut)
    if ($updated.Arguments -cne $link.Arguments.Replace($previous,$launcher) -or $updated.WorkingDirectory -ne $install -or
        [IO.File]::Exists($descriptor) -or (Get-PersistentState) -ne 'Enabled' -or
        [IO.File]::ReadAllText($record) -cne 'stored' -or [IO.File]::ReadAllText($preferences) -cne 'preferences') {
        throw 'Refresh failed to preserve access and publish the new snapshot'
    }
    Install-MailRuntime
    foreach ($file in $files.Keys) {
        if (-not (Test-OwnerStoreFile (Join-Path $install $file))) { throw 'Unprotected runtime' }
    }
    if (Test-MailRunning) { throw 'Unexpected service' }
    Stop-MailRuntime
    $locked = [IO.File]::Open((Join-Path $root 'mail.lock'),'CreateNew','ReadWrite','None')
    try { if (-not (Test-MailRunning)) { throw 'Missing service lock' } } finally { $locked.Dispose() }
    [IO.File]::AppendAllText((Join-Path $install 'mail_worker.py'),'# changed')
    Write-PrivateFile $descriptor ([Text.Encoding]::ASCII.GetBytes('running'))
    Assert-RefreshRejected Enabled INSTALL
    Set-PersistentState Revoke
    Assert-RefreshRejected Revoked REFRESH
    if ([IO.File]::Exists($record)) { throw 'Refresh recreated a revoked record' }
    Write-Output 'Isolated installation passed'
} finally {
    if ((Split-Path $base -Parent) -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
        (Split-Path $base -Leaf) -notmatch '^install-test-[0-9a-f]{32}$') { throw 'Unexpected fixture directory' }
    [IO.Directory]::Delete($base,$true)
}
