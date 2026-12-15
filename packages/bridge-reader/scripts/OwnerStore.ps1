# Windows PowerShell 5.1 / .NET Framework 4.8. Dot-source from the private
# operator console only. No command-line secrets, environment options or logs.
Add-Type -AssemblyName System.Security -ErrorAction Stop

function Get-OwnerStoreBase {
    return [Environment]::GetFolderPath('LocalApplicationData')
}

function Test-OwnerStorePath([string]$Path, [bool]$Directory) {
    try { $attrs = [IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException] { return $false }
    catch [IO.DirectoryNotFoundException] { return $false }
    if ($attrs.HasFlag([IO.FileAttributes]::ReparsePoint) -or
        $attrs.HasFlag([IO.FileAttributes]::Directory) -ne $Directory) { throw 'Unexpected store path' }
    return $true
}

function New-OwnerStoreAcl([bool]$Directory) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($Directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $inherit = [Security.AccessControl.InheritanceFlags]::None
    }
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', $inherit, 'None', 'Allow'))
    return $acl
}

function Assert-OwnerStoreAcl($Acl, [bool]$Directory) {
    $identity = [Security.Principal.SecurityIdentifier]
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rules = @($Acl.GetAccessRules($true, $true, $identity))
    $expected = if ($Directory) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    if (-not $Acl.AreAccessRulesProtected -or -not $Acl.GetOwner($identity).Equals($sid) -or
        $rules.Count -ne 1 -or -not $rules[0].IdentityReference.Equals($sid) -or
        $rules[0].IsInherited -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].PropagationFlags -ne 'None' -or
        $rules[0].InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]$expected) {
        throw 'Unsafe store permissions'
    }
}

function Get-OwnerStoreDirectory {
    $base = Get-OwnerStoreBase
    if (-not [IO.Path]::IsPathRooted($base) -or $base -notmatch '^[a-z]:\\' -or
        -not (Test-OwnerStorePath $base $true)) { throw 'Local profile required' }
    $dir = [IO.Path]::Combine($base, 'ProtonReader')
    if (Test-OwnerStorePath $dir $true) {
        Assert-OwnerStoreAcl ([IO.Directory]::GetAccessControl($dir)) $true
    }
    return $dir
}

function Test-OwnerStore {
    $path = [IO.Path]::Combine((Get-OwnerStoreDirectory), 'inbox.v1')
    if (-not (Test-OwnerStorePath $path $false)) { return $false }
    Assert-OwnerStoreAcl ([IO.File]::GetAccessControl($path)) $false
    return $true
}

function Get-OwnerStoreKey([SecureString]$Phrase, [byte[]]$Salt, [byte[]]$RejectPassword) {
    if ($null -eq $Phrase -or $Phrase.Length -lt 14 -or $Phrase.Length -gt 1024 -or
        $Salt.Length -ne 16) { throw 'Invalid owner phrase or salt' }
    $bytes = [byte[]]::new(2 * $Phrase.Length)
    try {
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Phrase)
        try { [Runtime.InteropServices.Marshal]::Copy($ptr, $bytes, 0, $bytes.Length) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
        if ($null -ne $RejectPassword -and $RejectPassword.Length -eq $Phrase.Length) {
            $different = 0
            for ($i=0; $i -lt $RejectPassword.Length; $i++) {
                $different = $different -bor ($bytes[2*$i] -bxor $RejectPassword[$i]) -bor $bytes[2*$i+1]
            }
            if ($different -eq 0) { throw 'Use an independent owner phrase' }
        }
        $kdf = [Security.Cryptography.Rfc2898DeriveBytes]::new(
            $bytes, $Salt, 600000, [Security.Cryptography.HashAlgorithmName]::SHA256)
        try { return ,$kdf.GetBytes(32) } finally { $kdf.Dispose() }
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
}

# Match the IMAP adapter's printable ASCII requirement. Do not manufacture
# immutable plaintext strings for the username, password or owner phrase.
function Copy-OwnerField([SecureString]$Field, [byte[]]$Buffer, [int]$Offset) {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Field)
    try {
        for ($i=0; $i -lt $Field.Length; $i++) {
            $code = [Runtime.InteropServices.Marshal]::ReadInt16($ptr, 2*$i)
            if ($code -lt 32 -or $code -gt 126) { throw 'Unsupported credential' }
            $Buffer[$Offset + $i] = $code
        }
    } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Save-OwnerStore([SecureString]$Username, [SecureString]$Password, [string]$Pin, [SecureString]$Phrase) {
    if ($Pin -notmatch '\A[0-9a-f]{64}\z' -or $null -eq $Username -or $null -eq $Password -or
        $Username.Length -lt 1 -or $Username.Length -gt 254 -or
        $Password.Length -lt 1 -or $Password.Length -gt 256) { throw 'Invalid store input' }
    if (Test-OwnerStore) { throw 'Store already exists' }
    $salt = [byte[]]::new(16)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($salt) } finally { $rng.Dispose() }

    # Clear payload: 64 ASCII hex leaf digest, one username-length byte,
    # username, then the remaining bytes are the Bridge password.
    $plain = [byte[]]::new(65 + $Username.Length + $Password.Length)
    $reject = [byte[]]::new($Password.Length)
    $key = $null
    try {
        [Text.Encoding]::ASCII.GetBytes($Pin.ToLowerInvariant()).CopyTo($plain, 0)
        $plain[64] = $Username.Length
        Copy-OwnerField $Username $plain 65
        Copy-OwnerField $Password $reject 0
        $reject.CopyTo($plain, 65 + $Username.Length)
        $key = Get-OwnerStoreKey $Phrase $salt $reject
        $sealed = [Security.Cryptography.ProtectedData]::Protect(
            $plain, $key, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    } finally {
        [Array]::Clear($plain, 0, $plain.Length)
        [Array]::Clear($reject, 0, $reject.Length)
        if ($null -ne $key) { [Array]::Clear($key, 0, $key.Length) }
    }
    if ($sealed.Length -gt 8192) { throw 'Unexpected protected data length' }

    $dir = Get-OwnerStoreDirectory
    if (-not (Test-OwnerStorePath $dir $true)) {
        $null = [IO.Directory]::CreateDirectory($dir, (New-OwnerStoreAcl $true))
    }
    $dir = Get-OwnerStoreDirectory
    $path = [IO.Path]::Combine($dir, 'inbox.v1')
    $temp = [IO.Path]::Combine($dir, [Guid]::NewGuid().ToString('N') + '.tmp')
    $stream = [IO.FileStream]::new($temp, [IO.FileMode]::CreateNew,
        [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None,
        4096, [IO.FileOptions]::WriteThrough, (New-OwnerStoreAcl $false))
    try {
        try {
            Assert-OwnerStoreAcl $stream.GetAccessControl() $false
            # V1: 4-byte format tag, salt, 16-bit LE length, protected payload.
            $stream.Write([Text.Encoding]::ASCII.GetBytes('PR01'), 0, 4)
            $stream.Write($salt, 0, 16)
            $stream.Write([BitConverter]::GetBytes([uint16]$sealed.Length), 0, 2)
            $stream.Write($sealed, 0, $sealed.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        # Two-argument Move rejects an existing destination, even after a race.
        [IO.File]::Move($temp, $path)
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Read-OwnerStore([string]$Pin, [SecureString]$Phrase) {
    if ($Pin -notmatch '\A[0-9a-f]{64}\z' -or -not (Test-OwnerStore)) { throw 'Store unavailable' }
    $path = [IO.Path]::Combine((Get-OwnerStoreDirectory), 'inbox.v1')
    $stream = [IO.File]::Open($path, 'Open', 'Read', 'None')
    try {
        Assert-OwnerStoreAcl $stream.GetAccessControl() $false
        if ($stream.Length -lt 23 -or $stream.Length -gt 8214) { throw 'Invalid store size' }
        $reader = [IO.BinaryReader]::new($stream)
        if ([Text.Encoding]::ASCII.GetString($reader.ReadBytes(4)) -cne 'PR01') { throw 'Unknown format' }
        $salt = $reader.ReadBytes(16)
        $length = $reader.ReadUInt16()
        if ($stream.Length -ne (22 + $length)) { throw 'Invalid store length' }
        $sealed = $reader.ReadBytes($length)
        if ($sealed.Length -ne $length) { throw 'Incomplete store' }
    } finally { $stream.Dispose() }

    $key = Get-OwnerStoreKey $Phrase $salt $null
    try {
        $plain = [Security.Cryptography.ProtectedData]::Unprotect(
            $sealed, $key, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    } catch { throw 'Cannot unlock protected store' }
    finally { [Array]::Clear($key, 0, $key.Length) }

    $username = [SecureString]::new()
    $password = [SecureString]::new()
    try {
        if ($plain.Length -lt 67 -or $plain.Length -gt 575 -or
            [Text.Encoding]::ASCII.GetString($plain, 0, 64) -cne $Pin.ToLowerInvariant()) {
            throw 'Invalid store or changed certificate'
        }
        $size = [int]$plain[64]
        $remaining = $plain.Length - 65 - $size
        if ($size -lt 1 -or $size -gt 254 -or $remaining -lt 1 -or $remaining -gt 256) { throw 'Invalid fields' }
        for ($i=65; $i -lt $plain.Length; $i++) {
            if ($plain[$i] -lt 32 -or $plain[$i] -gt 126) { throw 'Invalid fields' }
            if ($i -lt (65 + $size)) { $username.AppendChar([char]$plain[$i]) }
            else { $password.AppendChar([char]$plain[$i]) }
        }
        $username.MakeReadOnly()
        $password.MakeReadOnly()
        return [pscustomobject]@{Username=$username;Password=$password}
    } catch {
        $username.Dispose()
        $password.Dispose()
        throw 'Cannot verify protected fields or certificate'
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
}
