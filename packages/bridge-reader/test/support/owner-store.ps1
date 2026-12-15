# Synthetic Windows-only test. Substitute only the base directory before any
# store operation. Never read or write a real user's credential store.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\scripts\OwnerStore.ps1')
$sample = [IO.Path]::Combine([IO.Path]::GetTempPath(), ('reader-test-' + [Guid]::NewGuid().ToString('N')))
function Get-OwnerStoreBase { return $script:sample }
function Assert-StoreTest([bool]$Condition) {
    if (-not $Condition) { throw ('Store assertion failed at line ' + $MyInvocation.ScriptLineNumber) }
}
function Assert-StoreFailure([scriptblock]$Case) {
    $rejected = $false
    try { $null = & $Case } catch { $rejected = $true }
    if (-not $rejected) { throw ('Expected rejection at line ' + $MyInvocation.ScriptLineNumber) }
}
function New-StoreFixtureField([string]$Value) {
    $s = [SecureString]::new()
    foreach ($ch in $Value.ToCharArray()) { $s.AppendChar($ch) }
    return $s
}

function Assert-StoreFields($Value, [switch]$Persistent) {
    try {
        $names = $Value.PSObject.Properties.Name -join ','
        if ($Persistent) {
            Assert-StoreTest ($names -ceq 'Username,Password,Pin' -and $Value.Pin -ceq $pin)
        } else { Assert-StoreTest ($names -ceq 'Username,Password') }
        Assert-StoreTest ($Value.Username -is [SecureString] -and $Value.Password -is [SecureString])
        Assert-StoreTest ($Value.Username.IsReadOnly() -and $Value.Password.IsReadOnly())
        Assert-StoreTest ([Net.NetworkCredential]::new('', $Value.Username).Password -ceq 'fixture@example.invalid')
        Assert-StoreTest ([Net.NetworkCredential]::new('', $Value.Password).Password -ceq 'fixture-password')
    } finally { $Value.Username.Dispose(); $Value.Password.Dispose() }
}

function Test-PersistentFixture {
    $lock = Enter-OwnerLock
    try {
        Assert-StoreTest ($lock -is [IO.FileStream] -and $lock.Name -ceq $lockPath)
        Assert-OwnerStoreAcl $lock.GetAccessControl() $false
        Assert-StoreFailure { [IO.File]::Open($lockPath, 'Open', 'Read', 'None').Dispose() }
        Assert-StoreTest ((Get-PersistentState) -ceq 'Absent')
        Assert-StoreFailure { Read-OwnerStore -Persistent }
        Assert-StoreFailure { Set-PersistentState -Action Enable }
        Assert-StoreFailure { Set-PersistentState -Action Disable }
        Assert-StoreFailure { Save-OwnerStore -Persistent -Username $user -Password $pw -Pin 'invalid' }
        Assert-StoreFailure { Save-OwnerStore -Persistent -Username $user -Password $pw -Pin $pin -Phrase $phrase }
        Save-OwnerStore -Persistent -Username $user -Password $pw -Pin $pin.ToUpperInvariant()
        Assert-StoreTest ((Get-PersistentState) -ceq 'Enabled')
        Assert-OwnerStoreAcl ([IO.File]::GetAccessControl($active)) $false
        $v2 = [IO.File]::ReadAllBytes($active)
        Assert-StoreTest ([Text.Encoding]::ASCII.GetString($v2,0,4) -ceq 'PR02')
        foreach ($encoding in [Text.Encoding]::ASCII, [Text.Encoding]::Unicode) {
            Assert-StoreTest ($encoding.GetString($v2) -notmatch 'fixture|operator|example|password|abababab')
        }
        Assert-StoreFailure { Save-OwnerStore -Persistent -Username $user -Password $pw -Pin ('cd' * 32) }
        Assert-StoreFailure { Read-OwnerStore -Persistent -Phrase $phrase }
        Assert-StoreFailure { Read-OwnerStore -Persistent -Pin ('cd' * 32) }
        Assert-StoreFailure { Read-OwnerStore -Persistent -Pin '' }
        Assert-StoreFields (Read-OwnerStore -Persistent -Pin $pin) -Persistent
        Assert-StoreFields (Read-OwnerStore -Persistent) -Persistent

        # Rewriting a version tag cannot convert the phrase store to v2.
        $substitute = $raw.Clone()
        $substitute[3] = [byte][char]'2'
        [IO.File]::WriteAllBytes($active, $substitute)
        Assert-StoreFailure { Read-OwnerStore -Persistent }
        foreach ($i in 3, 4, -1) {
            $damaged = $v2.Clone()
            $damaged[$i] = $damaged[$i] -bxor 1
            [IO.File]::WriteAllBytes($active, $damaged)
            Assert-StoreFailure { Read-OwnerStore -Persistent }
        }
        [IO.File]::WriteAllBytes($active, $v2)
        Set-PersistentState -Action Disable
        Set-PersistentState -Action Disable
        Assert-StoreTest ((Get-PersistentState) -ceq 'Disabled' -and -not [IO.File]::Exists($active))
        Assert-StoreFailure { Read-OwnerStore -Persistent }
        Assert-StoreFailure { Save-OwnerStore -Persistent -Username $user -Password $pw -Pin $pin }
        Set-PersistentState -Action Enable
        Set-PersistentState -Action Enable
        Assert-StoreTest ([Convert]::ToBase64String([IO.File]::ReadAllBytes($active)) -ceq [Convert]::ToBase64String($v2))
        Assert-StoreFields (Read-OwnerStore -Persistent) -Persistent
    } finally { $lock.Dispose() }

    $lock = Enter-OwnerLock
    try {
        # Simulate interrupted revoke by holding the active record open.
        $busy = [IO.File]::Open($active, 'Open', 'Read', 'None')
        try { Assert-StoreFailure { Set-PersistentState -Action Revoke } }
        finally { $busy.Dispose() }
        Assert-StoreTest ((Get-PersistentState) -ceq 'Revoked' -and [IO.File]::Exists($active))
        Assert-StoreFailure { Read-OwnerStore -Persistent }
        Assert-StoreFailure { Save-OwnerStore -Persistent -Username $user -Password $pw -Pin $pin }
        Set-PersistentState -Action Revoke
        Assert-StoreTest (-not [IO.File]::Exists($active))
        Assert-StoreTest ([IO.File]::ReadAllBytes($revoked).Length -eq 0)
        Assert-OwnerStoreAcl ([IO.File]::GetAccessControl($revoked)) $false
        Assert-StoreFailure { Set-PersistentState -Action Enable }
        Assert-StoreFailure { Read-OwnerStore -Persistent }
        Save-OwnerStore -Persistent -Username $user -Password $pw -Pin $pin
        Assert-StoreTest (-not [IO.File]::Exists($revoked))
        Assert-StoreFields (Read-OwnerStore -Persistent) -Persistent
        Set-PersistentState -Action Disable
        Set-PersistentState -Action Revoke
        Assert-StoreTest ((Get-PersistentState) -ceq 'Revoked' -and -not [IO.File]::Exists($disabled))
        Assert-StoreTest ([Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -ceq [Convert]::ToBase64String($raw))

        # Replacements that merely inherit the owner's ACL are untrusted.
        [IO.File]::Delete($revoked)
        foreach ($path in $active, $disabled, $revoked) {
            [IO.File]::WriteAllBytes($path, $v2)
            Assert-StoreFailure { Get-PersistentState }
            Assert-StoreFailure { Read-OwnerStore -Persistent }
            [IO.File]::Delete($path)
        }
    } finally { $lock.Dispose() }
    [IO.File]::Delete($lockPath)
    [IO.File]::WriteAllBytes($lockPath, [byte[]]::new(0))
    Assert-StoreFailure { (Enter-OwnerLock).Dispose() }
    [IO.File]::Delete($lockPath)
}

$dir = [IO.Path]::Combine($sample, 'ProtonReader')
$file = [IO.Path]::Combine($dir, 'inbox.v1')
$active = [IO.Path]::Combine($dir, 'inbox.v2')
$disabled = [IO.Path]::Combine($dir, 'inbox.v2.disabled')
$revoked = [IO.Path]::Combine($dir, 'inbox.v2.revoked')
$lockPath = [IO.Path]::Combine($dir, 'owner.lock')
$descriptor = [IO.Path]::Combine($dir, 'test-descriptor')
$pin = 'ab' * 32
$user = New-StoreFixtureField 'fixture@example.invalid'
$pw = New-StoreFixtureField 'fixture-password'
$phrase = New-StoreFixtureField ('six fixture words for this operator ' + [char]0x00f1)
$wrong = New-StoreFixtureField 'independent wrong phrase'
$short = New-StoreFixtureField 'too short'
$fields = @($user, $pw, $phrase, $wrong, $short)
$null = [IO.Directory]::CreateDirectory($sample)
try {
    Assert-StoreTest ((Get-OwnerStoreBase) -ceq $sample)
    Assert-StoreTest ((Get-OwnerStoreDirectory) -ceq $dir)
    Assert-StoreTest (-not (Test-OwnerStore))
    Assert-StoreFailure { Save-OwnerStore $user $pw 'not a digest' $phrase }
    Assert-StoreFailure { Save-OwnerStore $user $pw $pin $short }
    Assert-StoreFailure { Save-OwnerStore $user $pw $pin $pw }
    Assert-StoreTest (-not [IO.Directory]::Exists($dir))
    Assert-StoreTest (@(Save-OwnerStore -Username $user -Password $pw -Pin $pin -Phrase $phrase).Count -eq 0)
    Assert-StoreTest (Test-OwnerStore)
    Assert-StoreTest ([IO.Directory]::GetFileSystemEntries($dir).Count -eq 1)
    $raw = [IO.File]::ReadAllBytes($file)
    Assert-StoreTest ([Text.Encoding]::ASCII.GetString($raw,0,4) -ceq 'PR01')
    foreach ($encoding in [Text.Encoding]::ASCII, [Text.Encoding]::Unicode) {
        Assert-StoreTest ($encoding.GetString($raw) -notmatch 'fixture|operator|example|password|abababab')
    }
    Assert-StoreFailure { Save-OwnerStore $user $pw $pin $phrase }
    Assert-StoreTest ([Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -ceq [Convert]::ToBase64String($raw))

    # A newly created sibling inherits only the operator's permissions.
    [IO.File]::WriteAllText($descriptor, 'fixture')
    $rules = @([IO.File]::GetAccessControl($descriptor).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    Assert-StoreTest ($rules.Count -eq 1 -and $rules[0].IsInherited -and
        $rules[0].IdentityReference.Equals([Security.Principal.WindowsIdentity]::GetCurrent().User))
    [IO.File]::Delete($descriptor)

    Test-PersistentFixture
    Assert-StoreFields (Read-OwnerStore -Pin $pin.ToUpperInvariant() -Phrase $phrase)
    Assert-StoreFailure { Read-OwnerStore -Phrase $phrase }
    Assert-StoreFailure { Read-OwnerStore -Pin $pin }
    Assert-StoreFailure { Read-OwnerStore $pin $wrong }
    Assert-StoreFailure { Read-OwnerStore ('cd' * 32) $phrase }

    $tampered = $raw.Clone()
    $tampered[-1] = $tampered[-1] -bxor 1
    [IO.File]::WriteAllBytes($file, $tampered)
    Assert-StoreFailure { Read-OwnerStore $pin $phrase }
    [IO.File]::WriteAllBytes($file, ($raw + [byte]0))
    Assert-StoreFailure { Read-OwnerStore $pin $phrase }
    [IO.File]::WriteAllBytes($file, [byte[]]::new(8215))
    Assert-StoreFailure { Read-OwnerStore $pin $phrase }
    [IO.File]::WriteAllBytes($file, $raw)

    # Check extra principals in memory. Do not grant any users access on disk.
    $sid = [Security.Principal.SecurityIdentifier]::new('S-1-0-0')
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'Read', 'Allow')
    $acl = [IO.File]::GetAccessControl($file)
    $acl.AddAccessRule($rule)
    Assert-StoreFailure { Assert-OwnerStoreAcl $acl $false }
    $acl = [IO.Directory]::GetAccessControl($dir)
    $acl.AddAccessRule($rule)
    Assert-StoreFailure { Assert-OwnerStoreAcl $acl $true }
    # A replacement with inherited permissions must be rejected even when
    # its contents are valid. Repeat with an unprotected parent directory.
    [IO.File]::Delete($file)
    [IO.File]::WriteAllBytes($file, $raw)
    Assert-StoreFailure { Test-OwnerStore }
    Assert-StoreFailure { Read-OwnerStore $pin $phrase }
    [IO.File]::Delete($file)
    [IO.Directory]::Delete($dir)
    $null = [IO.Directory]::CreateDirectory($dir)
    Assert-StoreFailure { Test-OwnerStore }
    Assert-StoreFailure { (Enter-OwnerLock).Dispose() }
    Assert-StoreFailure { Save-OwnerStore $user $pw $pin $phrase }
    Assert-StoreTest (-not [IO.File]::Exists($file))
} finally {
    foreach ($field in $fields) { $field.Dispose() }
    foreach ($path in $descriptor, $file, $active, $disabled, $revoked, $lockPath) {
        if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
    }
    if ([IO.Directory]::Exists($dir)) { [IO.Directory]::Delete($dir) }
    [IO.Directory]::Delete($sample)
}
Write-Output 'Synthetic protected storage passed'
