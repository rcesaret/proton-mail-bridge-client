# Private, per-user Windows PowerShell 5.1 process. Only loopback TLS is accepted.
# No mailbox data or credentials in process arguments, environment or logs.
function Get-MailDigest([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Write-PrivateFile([string]$Path, [byte[]]$Bytes) {
    $tmp = Join-Path (Get-OwnerStoreDirectory) ([guid]::NewGuid().ToString('N') + '.tmp')
    $stream = [IO.FileStream]::new($tmp, 'CreateNew', [Security.AccessControl.FileSystemRights]::FullControl,
        'None', 4096, 'WriteThrough', (New-OwnerStoreAcl $false))
    try {
        try {
            Assert-OwnerStoreAcl $stream.GetAccessControl() $false
            $stream.Write($Bytes,0,$Bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if (Test-OwnerStoreFile $Path) {
            # PowerShell 5.1 coerces $null to an empty backup path.
            [IO.File]::Replace($tmp,$Path,[Management.Automation.Language.NullString]::Value)
        }
        else { [IO.File]::Move($tmp,$Path) }
    } finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
}

function Get-MailPreferences {
    $path = Join-Path (Get-OwnerStoreDirectory) 'preferences.v1'
    if (-not (Test-OwnerStoreFile $path)) { return '-' }
    if ([IO.FileInfo]::new($path).Length -gt 8192) { throw 'Invalid settings' }
    $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path),
        [Text.Encoding]::ASCII.GetBytes('ProtonReader/preferences/v1'), 'CurrentUser')
    try { return [Convert]::ToBase64String($plain) }
    finally { [Array]::Clear($plain, 0, $plain.Length) }
}

function Save-MailPreferences([string]$Data) {
    $plain = [Convert]::FromBase64String($Data)
    try {
        $box = [Security.Cryptography.ProtectedData]::Protect($plain,
            [Text.Encoding]::ASCII.GetBytes('ProtonReader/preferences/v1'), 'CurrentUser')
        Write-PrivateFile (Join-Path (Get-OwnerStoreDirectory) 'preferences.v1') $box
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
}

function Invoke-MailWorker([string]$Python, [string]$Payload) {
    $record = Read-OwnerStore -Persistent
    $worker = $null
    try {
        $settings = Get-MailPreferences
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.FileName = $Python
        $start.Arguments = '-I -S -B "' + (Join-Path $PSScriptRoot 'mail_worker.py') + '" --owner-request'
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.WorkingDirectory = $PSScriptRoot
        $start.EnvironmentVariables.Clear()
        $start.EnvironmentVariables['SystemRoot'] = [Environment]::GetFolderPath('Windows')
        $worker = [Diagnostics.Process]::Start($start)
        $worker.StandardInput.NewLine = [string][char]10
        $worker.StandardInput.AutoFlush = $true
        $identity = ConvertTo-Json -Compress -InputObject @{
            username = [Net.NetworkCredential]::new('', $record.Username).Password
            password = [Net.NetworkCredential]::new('', $record.Password).Password
            pin = $record.Pin
        }
        $worker.StandardInput.WriteLine($Payload + ' ' + $settings + ' ' + $identity)
        $identity = $null
        $record.Username.Dispose()
        $record.Password.Dispose()
        $reviewed = $false
        $certs = 0
        $saved = $false
        $watch = [Diagnostics.Stopwatch]::StartNew()
        while ($watch.ElapsedMilliseconds -lt 36000) {
            $pending = $worker.StandardOutput.ReadLineAsync()
            if (-not $pending.Wait([Math]::Max(1,[int](36000 - $watch.ElapsedMilliseconds)))) { throw 'Timeout' }
            $line = $pending.Result
            if ($line -cmatch '\ACERT ([A-Za-z0-9+/=]{1,32768})\z' -and $certs -lt 2) {
                $der = [Convert]::FromBase64String($Matches[1])
                if ((Get-MailDigest $der) -cne $record.Pin) { throw 'Changed peer' }
                $leaf = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
                try {
                    if ($leaf.NotBefore -gt [DateTime]::Now -or $leaf.NotAfter -le [DateTime]::Now) {
                        throw 'Expired peer'
                    }
                } finally { $leaf.Dispose() }
                $certs++
                $worker.StandardInput.WriteLine('TRUSTED')
            } elseif ($line -cmatch '\AREVIEW (SEND|PURGE) ([A-Za-z0-9+/=]+)\z' -and -not $reviewed -and $line.Length -le 262160) {
                $reviewed = $true
                $kind = $Matches[1]
                $preview = [Text.UTF8Encoding]::new($false,$true).GetString([Convert]::FromBase64String($Matches[2]))
                $watch.Stop()
                $ok = Confirm-MailAction -Kind $kind -Preview $preview
                $watch.Start()
                if ($ok -is [bool] -and $ok -and (Get-PersistentState) -eq 'Enabled') {
                    $worker.StandardInput.WriteLine('APPROVE')
                } else { $worker.StandardInput.WriteLine('DENY') }
            } elseif ($line -cmatch '\ASETTINGS ([A-Za-z0-9+/=]{1,4096})\z' -and -not $saved) {
                $saved = $true
                Save-MailPreferences $Matches[1]
                $worker.StandardInput.WriteLine('SAVED')
            } elseif ($line -and $line.Length -le 1048583 -and $line -cmatch '\ARESULT [A-Za-z0-9+/=]+\z') {
                $worker.StandardInput.Close()
                if (-not $worker.WaitForExit(2000) -or $worker.ExitCode -ne 0 -or
                    $worker.StandardOutput.ReadToEnd() -or $worker.StandardError.ReadToEnd()) { throw 'Incomplete exit' }
                return $line
            } else { throw 'Unavailable' }
        }
        throw 'Timeout'
    } finally {
        $record.Username.Dispose()
        $record.Password.Dispose()
        if ($null -ne $worker) {
            if (-not $worker.HasExited) { $worker.Kill(); $null = $worker.WaitForExit(3000) }
            $worker.Dispose()
        }
    }
}

function Read-MailFrame([Net.Security.SslStream]$Stream, [string]$Token) {
    $buffer = [byte[]]::new(98400)
    $n = 0
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        do {
            $remain = [int](4000 - $clock.ElapsedMilliseconds)
            if ($remain -le 0 -or $n -ge $buffer.Length) { throw 'Frame limit' }
            $task = $Stream.ReadAsync($buffer, $n, $buffer.Length - $n)
            if (-not $task.Wait($remain) -or $task.Result -lt 1) { throw 'Input' }
            $n += $task.Result
        } until ($buffer[$n-1] -eq 10)
        $line = [Text.Encoding]::ASCII.GetString($buffer,0,$n-1)
        if ($line -cnotmatch '\AMAIL ([0-9a-f]{64}) ([A-Za-z0-9+/=]+)\z' -or $Matches[2].Length -gt 98304) {
            throw 'Invalid frame'
        }
        $diff = 0
        for ($i=0; $i -lt 64; $i++) {
            $diff = $diff -bor ([int]$Token[$i] -bxor [int]$Matches[1][$i])
        }
        if ($diff -ne 0) { throw 'Invalid client' }
        return $Matches[2]
    } finally { [Array]::Clear($buffer,0,$buffer.Length) }
}

function Invoke-MailPeer($Client, $Certificate, [string]$Token, [string]$Python) {
    $tls = [Net.Security.SslStream]::new($Client.GetStream(),$false)
    try {
        $auth = $tls.AuthenticateAsServerAsync($Certificate,$false,[Security.Authentication.SslProtocols]::Tls12,$false)
        if (-not $auth.Wait(4000) -or -not $tls.IsEncrypted) { throw 'TLS' }
        $payload = Read-MailFrame $tls $Token
        $gate = Enter-OwnerLock
        try {
            if ((Get-PersistentState) -cne 'Enabled') { throw 'Paused' }
            $answer = Invoke-MailWorker $Python $payload
            $reply = [Text.Encoding]::ASCII.GetBytes($answer + [char]10)
            $tls.WriteTimeout = 3000
            $tls.Write($reply,0,$reply.Length)
            $tls.Flush()
        } finally { $gate.Dispose() }
    } finally { $tls.Dispose() }
}

function Start-MailListener([string]$Python) {
    $root = Get-OwnerStoreDirectory
    $descriptor = Join-Path $root 'mail.session'
    $mutexPath = Join-Path $root 'mail.lock'
    $null = Test-OwnerStorePath $mutexPath $false
    $mutex = [IO.FileStream]::new($mutexPath, 'OpenOrCreate', [Security.AccessControl.FileSystemRights]::FullControl,
        'None',4096,'None',(New-OwnerStoreAcl $false))
    $listener = $cert = $key = $published = $null
    try {
        Assert-OwnerStoreAcl $mutex.GetAccessControl() $false
        $random = [byte[]]::new(32)
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($random) } finally { $rng.Dispose() }
        $token = [BitConverter]::ToString($random).Replace('-','').ToLowerInvariant()
        $key = [Security.Cryptography.RSA]::Create(2048)
        $req = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=ProtonReader.local',$key,[Security.Cryptography.HashAlgorithmName]::SHA256,
            [Security.Cryptography.RSASignaturePadding]::Pkcs1)
        # Windows Schannel needs a provider-backed key. Import a temporary
        # certificate without PersistKeySet. No root or PFX file is installed.
        $leaf = $req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddYears(1))
        try {
            $pfx = $leaf.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx)
            try { $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($pfx) }
            finally { [Array]::Clear($pfx,0,$pfx.Length) }
        } finally { $leaf.Dispose() }
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
        $listener.ExclusiveAddressUse = $true
        $listener.Start(12)
        $published = ConvertTo-Json -Compress -InputObject @{
            token = $token
            pin = Get-MailDigest $cert.RawData
            port = $listener.LocalEndpoint.Port
        }
        $gate = Enter-OwnerLock
        try {
            if ((Get-PersistentState) -cne 'Enabled') { return }
            Write-PrivateFile $descriptor ([Text.Encoding]::ASCII.GetBytes($published))
        } finally { $gate.Dispose() }
        while ([IO.File]::Exists($descriptor) -and [IO.File]::Exists((Join-Path $root 'inbox.v2'))) {
            $accept = $listener.AcceptTcpClientAsync()
            while (-not $accept.Wait(2000)) {
                if (-not [IO.File]::Exists($descriptor) -or -not [IO.File]::Exists((Join-Path $root 'inbox.v2'))) { return }
            }
            $peer = $accept.Result
            try { Invoke-MailPeer $peer $cert $token $Python }
            catch { } # Never log errors, mail, session data or credentials.
            finally { $peer.Dispose() }
        }
    } finally {
        if ($listener) { $listener.Stop() }
        if ($cert) { $cert.Dispose() }
        if ($key) { $key.Dispose() }
        try {
            if ($published -and (Test-OwnerStoreFile $descriptor) -and
                [IO.File]::ReadAllText($descriptor) -ceq $published) { [IO.File]::Delete($descriptor) }
        } finally { $mutex.Dispose() }
    }
}
