# Run Connect once in a private Windows PowerShell console. No secrets in arguments.
[CmdletBinding()]
param([ValidateSet('Connect','Refresh','Status','Disable','Enable','Revoke','Check','Serve')]
      [string]$Action = 'Status')

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$stage = 'PLATFORM'
# Restrict module auto-loading to Windows modules. The worker also runs isolated.
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$files = @{
    'OwnerStore.ps1' = 'fe52d5ca5651bfbc2c7d39471eed40fc54817892ac17699c16fc50f05daf4f5a'
    'Mail-Broker.ps1' = '8a862aaab31714966e744970fdf6b0a1104ebd21f148b9ac241f967ad049d353'
    'Mail-Consent.ps1' = '4459c0f39393bb676f70c1301be54751a560d6d22a86d9dfb2f855c16ae13882'
    'mail_worker.py' = '5a85401a2148e304e5e0e5c52d9f6f9298aac57def1322ff6e2c558f269854dc'
    'mail_common.py' = 'bc285aeecacefc455cb9c348e03980e1d897bb69be3b483ef6581917f7d0e23f'
    'mail_read.py' = '2501271498b3875a7df64359b6f655038c4c1feea9977f8ef3a86ec7aab931a6'
    'mail_compose.py' = '4316421963edf753549c16cb70cd55de2e6dce147374bc23c7b6ba8315cb985d'
    'mail_actions.py' = 'cc2a9d3376728da2f56702a7a833cde2858bfa3a42e273f0d6d0a4f42ecf760c'
}
$enrollment = @{
    'Check-Bridge.ps1' = '8d82dc8e2584c65350efe51ac659d34358a0ef711cdebce55f522309364dedf7'
}

function Get-SourceHash([string]$Path) {
    if (([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Unexpected link' }
    $text = [IO.File]::ReadAllText($Path, [Text.UTF8Encoding]::new($false,$true)).Replace([string][char]13+[char]10,[string][char]10)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Assert-MailFiles([string]$Root, $Digests) {
    foreach ($item in $Digests.GetEnumerator()) {
        if ((Get-SourceHash (Join-Path $Root $item.Key)) -cne $item.Value) { throw 'Runtime content changed' }
    }
}

function Install-MailRuntime {
    # Copy an immutable versioned snapshot. Later checkout changes cannot
    # change the programs started at sign-in.
    if (-not (Test-OwnerStorePath $install $true)) {
        $null = [IO.Directory]::CreateDirectory($install,(New-OwnerStoreAcl $true))
    }
    Assert-OwnerStoreAcl ([IO.Directory]::GetAccessControl($install)) $true
    foreach ($name in $files.Keys) {
        $dest = Join-Path $install $name
        if (-not (Test-OwnerStoreFile $dest)) {
            $stream = [IO.FileStream]::new($dest,'CreateNew',[Security.AccessControl.FileSystemRights]::FullControl,
                'None',4096,'WriteThrough',(New-OwnerStoreAcl $false))
            try {
                $data = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot $name))
                $stream.Write($data,0,$data.Length)
                $stream.Flush($true)
            } finally { $stream.Dispose() }
        }
    }
    Assert-MailFiles $install $files
}

function Get-MailStartupDirectory { return [Environment]::GetFolderPath('Startup') }

function Set-MailStartup([switch]$Remove, [switch]$ValidateOnly) {
    $startup = Get-MailStartupDirectory
    if ($startup -notmatch '^[A-Za-z]:\\' -or -not (Test-OwnerStorePath $startup $true)) { throw 'Invalid startup directory' }
    $path = Join-Path $startup 'Proton Mail Agent (local).lnk'
    $exists = Test-OwnerStorePath $path $false
    if (-not $exists -and $Remove) { return }
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $prefix = '-NoProfile -NonInteractive -STA -WindowStyle Hidden -File "'
    $suffix = '" -Action Serve'
    if ($exists) {
        $pattern = '\A' + [regex]::Escape($prefix + $root + '\Runtime-') + '[a-f0-9]{64}' +
            [regex]::Escape('\Mail-Access.ps1' + $suffix) + '\z'
        if ($link.TargetPath -ne $powershellExe -or $link.Arguments -notmatch $pattern) { throw 'Unrelated shortcut' }
    }
    if ($ValidateOnly) { return }
    if ($Remove) { [IO.File]::Delete($path); return }
    $link.TargetPath = $powershellExe
    $link.WorkingDirectory = $install
    $link.Arguments = $prefix + $launcher + $suffix
    $link.Description = 'Local Proton Mail agent connector. Disable or revoke with Mail-Access.ps1.'
    $link.WindowStyle = 7
    $link.Save()
}

function Test-MailRunning {
    $path = Join-Path $root 'mail.lock'
    if (-not (Test-OwnerStorePath $path $false)) { return $false }
    try {
        $s = [IO.File]::Open($path,'Open','Read','None')
        $s.Dispose()
        return $false
    } catch [IO.IOException] {
        if (($_.Exception.GetBaseException().HResult -band 0xffff) -eq 32) { return $true }
        throw
    }
}

function Stop-MailRuntime {
    if (Test-OwnerStoreFile $descriptor) { [IO.File]::Delete($descriptor) }
    for ($i=0; $i -lt 70; $i++) {
        if (-not (Test-MailRunning)) { return }
        Start-Sleep -Milliseconds 100
    }
    throw 'Runtime busy'
}

function Invoke-MailRefresh {
    # An upgrade must never enroll, enable a paused login, or overwrite a
    # different startup item. Keep the existing broker available on failure
    # through installation and shortcut publication.
    $script:stage = 'REFRESH'
    $gate = Enter-OwnerLock
    try {
        if ((Get-PersistentState) -cne 'Enabled') { throw 'Enabled access required' }
        $script:stage = 'STARTUP'
        Set-MailStartup -ValidateOnly
        $script:stage = 'INSTALL'
        Install-MailRuntime
        $script:stage = 'STARTUP'
        Set-MailStartup
    } finally { $gate.Dispose() }
    # A finishing request may need the owner lock before the listener exits.
    $script:stage = 'RESTART'
    Stop-MailRuntime
}

try {
    if ($PSVersionTable.PSEdition -ne 'Desktop' -or -not [Environment]::Is64BitProcess) { throw 'Use Windows PowerShell' }
    $powershellExe = Join-Path $PSHOME 'powershell.exe'
    $profileDir = [Environment]::GetFolderPath('UserProfile')
    $python = Join-Path $profileDir '.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe'
    $stage = 'SOURCE'
    Assert-MailFiles $PSScriptRoot @{'OwnerStore.ps1' = $files['OwnerStore.ps1']}
    . (Join-Path $PSScriptRoot 'OwnerStore.ps1')
    $files['Mail-Access.ps1'] = Get-SourceHash $PSCommandPath
    if ($Action -notin 'Status','Disable','Revoke') {
        Assert-MailFiles $PSScriptRoot $files
        $stage = 'PYTHON'
        $sig = Get-AuthenticodeSignature -LiteralPath $python
        if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -cne 'OpenAI OpCo, LLC') {
            throw 'Untrusted runtime'
        }
    }
    if ($Action -eq 'Check') {
        $stage = 'ENROLLMENT'
        Assert-MailFiles $PSScriptRoot $enrollment
        Write-Output 'CHECK OK. Verified connector files and signed Python runtime. No login or profile changes.'
        exit 0
    }
    $stage = 'PROFILE'
    if ((Join-Path $profileDir 'AppData\Local') -ne (Get-OwnerStoreBase)) { throw 'Private profile required' }
    $root = Get-OwnerStoreDirectory
    $install = Join-Path $root ('Runtime-' + $files['Mail-Access.ps1'])
    $launcher = Join-Path $install 'Mail-Access.ps1'
    $descriptor = Join-Path $root 'mail.session'
    if ($Action -eq 'Status') {
        $state = Get-PersistentState
        $running = (Test-MailRunning) -and (Test-OwnerStoreFile $descriptor)
        Write-Output "Persistent access $state. Local connector running $running."
        exit 0
    }
    if ($Action -eq 'Serve') {
        $stage = 'BROKER'
        if ($PSCommandPath -ne $launcher -or (Get-PersistentState) -ne 'Enabled') { throw 'Not installed or disabled' }
        Assert-OwnerStoreAcl ([IO.Directory]::GetAccessControl($install)) $true
        foreach ($file in $files.Keys) {
            if (-not (Test-OwnerStoreFile (Join-Path $install $file))) { throw 'Untrusted files' }
        }
        . (Join-Path $install 'Mail-Consent.ps1')
        . (Join-Path $install 'Mail-Broker.ps1')
        Start-MailListener $python
        exit 0
    }

    if ($Action -in 'Disable','Revoke') {
        $stage = 'CONTROL'
        $gate = Enter-OwnerLock
        try { Set-PersistentState $Action }
        finally { $gate.Dispose() }
        Write-Output "Access stopped. Persistent record is $(Get-PersistentState)."
        $stage = 'STOP'
        Stop-MailRuntime
        $stage = 'STARTUP'
        Set-MailStartup -Remove
        Write-Output 'Connector stopped and startup removed. The optional phrase-protected store is unchanged.'
        exit 0
    }

    if ($Action -eq 'Refresh') {
        Invoke-MailRefresh
    } else {
        $stage = 'INSTALL'
        $gate = Enter-OwnerLock
        try {
            $state = Get-PersistentState
            if ($Action -eq 'Connect' -and $state -eq 'Disabled') { $stage = 'DISABLED'; throw 'Use Enable' }
            if ($Action -eq 'Enable' -and $state -notin 'Enabled','Disabled') { $stage = 'CONNECT'; throw 'Connect first' }
            Install-MailRuntime
        } finally { $gate.Dispose() }
        if ($Action -eq 'Connect' -and $state -ne 'Enabled') {
            $stage = 'ENROLLMENT'
            Assert-MailFiles $PSScriptRoot $enrollment
            Write-Output 'This connects local mail tools and starts the connector at Windows sign-in. Ctrl+C cancels.'
            & $powershellExe -NoProfile -File (Join-Path $PSScriptRoot 'Check-Bridge.ps1') -Persistent
            if ($LASTEXITCODE -ne 0) { exit 1 }
        }

        $stage = 'RESTART'
        Stop-MailRuntime
        $stage = 'STARTUP'
        Set-MailStartup
        if ($Action -eq 'Enable') {
            $gate = Enter-OwnerLock
            try { Set-PersistentState Enable } finally { $gate.Dispose() }
        }
    }
    $stage = 'START'
    $cmd = '-NoProfile -NonInteractive -STA -WindowStyle Hidden -File "' + $launcher + '" -Action Serve'
    $service = Start-Process -FilePath $powershellExe -ArgumentList $cmd -WorkingDirectory $install -WindowStyle Hidden -PassThru
    for ($i=0; $i -lt 120 -and -not $service.HasExited; $i++) {
        if ((Test-OwnerStoreFile $descriptor) -and (Test-MailRunning)) {
            Write-Output 'MAIL READY. You can close this console. Use Disable, Enable, Status or Revoke to manage access.'
            exit 0
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'Connector did not start'
} catch {
    if ($Action -ne 'Serve') { Write-Output "STOP $stage. Share only the code. Check Status before trying again." }
    exit 1
}
