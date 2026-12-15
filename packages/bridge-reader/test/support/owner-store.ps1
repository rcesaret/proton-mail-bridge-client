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

$dir = [IO.Path]::Combine($sample, 'ProtonReader')
$file = [IO.Path]::Combine($dir, 'inbox.v1')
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

    $value = Read-OwnerStore -Pin $pin.ToUpperInvariant() -Phrase $phrase
    try {
        Assert-StoreTest (($value.PSObject.Properties.Name -join ',') -ceq 'Username,Password')
        Assert-StoreTest ($value.Username -is [SecureString] -and $value.Password -is [SecureString])
        Assert-StoreTest ($value.Username.IsReadOnly() -and $value.Password.IsReadOnly())
        Assert-StoreTest ([Net.NetworkCredential]::new('', $value.Username).Password -ceq 'fixture@example.invalid')
        Assert-StoreTest ([Net.NetworkCredential]::new('', $value.Password).Password -ceq 'fixture-password')
    } finally { $value.Username.Dispose(); $value.Password.Dispose() }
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
    Assert-StoreFailure { Save-OwnerStore $user $pw $pin $phrase }
    Assert-StoreTest (-not [IO.File]::Exists($file))
} finally {
    foreach ($field in $fields) { $field.Dispose() }
    if ([IO.File]::Exists($descriptor)) { [IO.File]::Delete($descriptor) }
    if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
    if ([IO.Directory]::Exists($dir)) { [IO.Directory]::Delete($dir) }
    [IO.Directory]::Delete($sample)
}
Write-Output 'Synthetic protected storage passed'
