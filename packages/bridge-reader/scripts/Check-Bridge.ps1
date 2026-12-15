# Windows PowerShell 5.1 or newer. Run directly in your own local console.
# The trust check and the login run on separate connections.
[CmdletBinding()]
param([switch]$CheckOnly, [switch]$AgentSession, [switch]$Persistent)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$stage = 'RUNTIME'
$worker = $null
$login = $null
$secret = $null
$phrase = $null
$repeatPhrase = $null
$exitCode = 1

function Test-SameField([SecureString]$First, [SecureString]$Second) {
    if ($First.Length -ne $Second.Length) { return $false }
    $a = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($First)
    try {
        $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Second)
        try {
            $diff = 0
            for ($i=0; $i -lt $First.Length; $i++) {
                $diff = $diff -bor ([Runtime.InteropServices.Marshal]::ReadInt16($a,2*$i) -bxor [Runtime.InteropServices.Marshal]::ReadInt16($b,2*$i))
            }
            return ($diff -eq 0)
        } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($a) }
}

function Assert-SignedProgram([string]$Path, [string[]]$Publishers) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -cnotin $Publishers) {
        throw 'Unknown publisher'
    }
}

# Detect stale or mixed versions before offering a credential prompt. The
# operator must still use a trusted checkout and a private Windows console.
function Assert-ReaderSource([string]$Path, [string]$Expected) {
    $sourceText = [IO.File]::ReadAllText($Path).Replace(([string][char]13 + [char]10), [string][char]10)
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $actual = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($sourceText))).Replace('-', '')
        if ($actual -ne $Expected) { throw 'Unexpected reader build' }
    } finally { $hash.Dispose() }
}

function Get-BridgeOwner([int]$Port, [int]$ClientProcess) {
    # Check the accepted connection and its reverse, not just a listener.
    $server = @(Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -LocalPort 1143 -RemoteAddress 127.0.0.1 -RemotePort $Port)
    $client = @(Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -LocalPort $Port -RemoteAddress 127.0.0.1 -RemotePort 1143)
    if ($server.Count -ne 1 -or $client.Count -ne 1 -or $client[0].OwningProcess -ne $ClientProcess) {
        throw 'Socket ownership unknown'
    }
    return $server[0].OwningProcess
}

function Confirm-BridgeOwner([int]$Port, [int]$ClientProcess) {
    $script:stage = 'SOCKET'
    $owner = Get-BridgeOwner $Port $ClientProcess
    $script:stage = 'IMAGE'
    $service = Get-Process -Id $owner
    $expected = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Proton AG\Proton Mail Bridge\bridge.exe'
    if ($service.Path -ne $expected) { throw 'Unexpected Bridge image' }
    $script:stage = 'PUBLISHER'
    Assert-SignedProgram $expected @('Proton AG')
    $script:stage = 'CHANGED'
    if ($service.HasExited -or (Get-BridgeOwner $Port $ClientProcess) -ne $owner) {
        throw 'Connection changed'
    }
}

function Read-BridgeReply {
    $pending = $worker.StandardOutput.ReadLineAsync()
    if (-not $pending.Wait(30000)) { throw 'Timeout' }
    $reply = $pending.Result
    if ($reply -cmatch '^STOP (PROBE|OWNER|INPUT|CHECK|CONFIG|CONNECT|STARTTLS|TLS|CAPABILITY|CREDENTIALS|LOGIN|STATUS|EXAMINE|UNSELECT|RECHECK|LOGOUT|TIMEOUT|ENABLE|LOCAL|CLEANUP)$') {
        $script:stage = $Matches[1]
        throw 'Stopped'
    }
    if (-not $reply) { throw 'No response' }
    return $reply
}

function Write-BridgeRequest([string]$Value) {
    if ($Value -cnotmatch '^[\x20-\x7e]{1,4094}$') { throw 'Invalid input' }
    $bytes = [Text.Encoding]::ASCII.GetBytes($Value + [char]10)
    try {
        $worker.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        $worker.StandardInput.BaseStream.Flush()
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
}

try {
    if ($Persistent) {
        if ($AgentSession) { throw 'Choose one enrollment mode' }
        $AgentSession = $true
    }
    if (-not [Environment]::Is64BitProcess) { throw '64-bit console required' }
    if (-not $CheckOnly -and ($Host.Name -ne 'ConsoleHost' -or [Console]::IsInputRedirected -or
        [Console]::IsOutputRedirected -or (Test-Path variable:PSSenderInfo))) {
        $stage = 'LOCAL_CONSOLE'
        throw 'Use a local interactive console'
    }
    $node = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
    Assert-SignedProgram $node @('OpenAI OpCo, LLC')
    if ((Get-Item -LiteralPath $node).VersionInfo.FileMajorPart -lt 24) { throw 'Unsupported runtime' }
    $stage = 'SOURCE'
    $source = Join-Path $PSScriptRoot 'owner-counts.mjs'
    Assert-ReaderSource $source '38d129adebba2868848544b9e873654197254ae387e3dbbc2fa7163d7313c438'
    Assert-ReaderSource (Join-Path $PSScriptRoot '..\src\bridge-connection.mjs') '4d2c6f311a48a01b2170b8c06fa87a2177ed95e58c86d4901f553bb7535e64e5'
    if ($AgentSession) {
        $source = Join-Path $PSScriptRoot 'inbox-owner.mjs'
        $store = Join-Path $PSScriptRoot 'OwnerStore.ps1'
        Assert-ReaderSource $source '2f51b2f52e8693d4f77c16ae153baefbe19fe33e763f24362c223b48a962a655'
        Assert-ReaderSource $store 'fe52d5ca5651bfbc2c7d39471eed40fc54817892ac17699c16fc50f05daf4f5a'
        . $store
        $stage = 'PROFILE'
        $homeDir = [Environment]::GetFolderPath('UserProfile')
        if ((Join-Path $homeDir 'AppData\Local') -ne [Environment]::GetFolderPath('LocalApplicationData')) {
            throw 'Unexpected profile path'
        }
    }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $node
    $start.Arguments = '"' + $source + '" --owner-pipe'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.WorkingDirectory = $PSScriptRoot
    $start.EnvironmentVariables.Clear()
    $start.EnvironmentVariables['SystemRoot'] = [Environment]::GetFolderPath('Windows')
    if ($AgentSession) { $start.EnvironmentVariables['USERPROFILE'] = $homeDir }
    $stage = 'PROBE'
    $worker = [Diagnostics.Process]::Start($start)
    $probe = Read-BridgeReply
    if ($probe -cnotmatch '^PEER ([1-9][0-9]{0,4})$') { throw 'Bad connection' }
    $stage = 'OWNER'
    Confirm-BridgeOwner ([int]$Matches[1]) $worker.Id
    Write-BridgeRequest 'VERIFIED'
    $ready = Read-BridgeReply
    if ($AgentSession) {
        if ($ready -cnotmatch '^READY ([a-f0-9]{64})$') { throw 'Missing verified identity' }
        $pin = $Matches[1]
    } elseif ($ready -cne 'READY') { throw 'Not ready' }
    Write-Host 'Verified the signed Proton Mail Bridge process on 127.0.0.1 port 1143 (STARTTLS).'
    if ($CheckOnly) {
        Write-BridgeRequest 'STOP'
        if ((Read-BridgeReply) -cne 'STOPPED') { throw 'Incomplete' }
        if (-not $worker.WaitForExit(4000) -or $worker.ExitCode -ne 0) { throw 'Incomplete exit' }
        Write-Host 'PREFLIGHT OK. No login was attempted.'
    } elseif ($AgentSession) {
        if ($Persistent) {
            Write-Host 'Connect Proton Mail on this Windows account until disabled or revoked.'
            Write-Host 'Allow reading, drafting, organizing, Trash and connector settings. Confirm send and permanent deletion locally.'
            Write-Host 'Same-user software can access this login. Model providers may retain tool results.'
        } else {
            Write-Host 'Allow local apps with this session grant to read INBOX totals and unread counts.'
            Write-Host '12 requests maximum, 25 minutes. No headers, bodies, message lists, writes or sending.'
            Write-Host 'Codex and Claude may retain the counts and times in their chat histories.'
        }
        $stage = 'STORE'
        $enrolled = Test-OwnerStore
        if ($enrolled) {
            $stage = 'UNLOCK'
            $phrase = Read-Host 'Local unlock phrase (masked)' -AsSecureString
            $record = Read-OwnerStore -Pin $pin -Phrase $phrase
            $login = $record.Username
            $secret = $record.Password
        } else {
            Write-Host 'First use. Use the existing Mailbox details from Bridge. Never enter your Proton account password.'
            Write-Host 'Your sign-in will be encrypted for this Windows user after verification.'
            $stage = 'INPUT'
            $login = Read-Host 'Bridge username (masked)' -AsSecureString
            $secret = Read-Host 'Existing Bridge-generated password (masked)' -AsSecureString
            if ($login.Length -lt 1 -or $login.Length -gt 254 -or $secret.Length -lt 1 -or $secret.Length -gt 256) {
                throw 'Invalid length'
            }
            if (-not $Persistent) {
            $stage = 'PHRASE'
            Write-Host 'Choose a separate strong local unlock phrase (14+ characters). Save it in your password manager.'
            $phrase = Read-Host 'New local unlock phrase (masked)' -AsSecureString
            $repeatPhrase = Read-Host 'Repeat local unlock phrase (masked)' -AsSecureString
            if ($phrase.Length -lt 14 -or $phrase.Length -gt 1024 -or
                -not (Test-SameField $phrase $repeatPhrase) -or (Test-SameField $phrase $secret)) {
                throw 'Invalid or mismatched local unlock phrase'
            }
            $repeatPhrase.Dispose()
            $repeatPhrase = $null
            }
        }
        $stage = 'CHECK'
        Write-BridgeRequest (ConvertTo-Json -Compress -InputObject @{
            username = [Net.NetworkCredential]::new('', $login).Password
            password = [Net.NetworkCredential]::new('', $secret).Password
        })
        if ((Read-BridgeReply) -cne 'VALIDATED') { throw 'Login verification failed' }
        if ($Persistent) {
            Write-BridgeRequest 'FINISH'
            if ((Read-BridgeReply) -cne 'FINISHED' -or -not $worker.WaitForExit(4000) -or $worker.ExitCode -ne 0) {
                throw 'Incomplete enrollment'
            }
            $stage = 'SAVE'
            $gate = Enter-OwnerLock
            try { Save-OwnerStore -Persistent -Username $login -Password $secret -Pin $pin }
            finally { $gate.Dispose() }
            Write-Host 'Persistent login verified and encrypted for this Windows user.'
            exit 0
        } elseif (-not $enrolled) {
            $stage = 'SAVE'
            Save-OwnerStore -Username $login -Password $secret -Pin $pin -Phrase $phrase
            Write-Host 'Encrypted login saved locally.'
        }
        $login.Dispose()
        $secret.Dispose()
        $phrase.Dispose()
        $login = $null
        $secret = $null
        $phrase = $null
        $stage = 'ENABLE'
        Write-BridgeRequest 'ENABLE'
        if ((Read-BridgeReply) -cne 'RUNNING') { throw 'No active session' }
        Write-Host 'SESSION READY. Leave this window open. Press Enter to end access early.'
        while (-not $worker.WaitForExit(250)) {
            if ([Console]::KeyAvailable -and [Console]::ReadKey($true).Key -eq 'Enter') {
                Write-BridgeRequest 'STOP'
                break
            }
        }
        $ended = Read-BridgeReply
        if ($ended -cnotmatch '^ENDED (CLOSED|EXPIRED|LIMIT)$') { throw 'Unexpected end' }
        Write-Host 'Session ended. The local login is locked.'
    } else {
        $stage = 'INPUT'
        Write-Host 'One read-only check. No headers, bodies, changes or message lists.'
        Write-Host 'Enter the exact IMAP name, e.g. Folders/Trial, Labels/Trial or INBOX. Blank cancels.'
        $mailbox = Read-Host 'Folder to check'
        if ([string]::IsNullOrEmpty($mailbox)) {
            Write-BridgeRequest 'STOP'
            Write-Host 'Cancelled. No login was attempted.'
            exit 0
        }
        if ($mailbox.Length -gt 128 -or $mailbox -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._ -]*(/[A-Za-z0-9][A-Za-z0-9._ -]*)*$' -or $mailbox -match ' ($|/)') {
            throw 'Invalid folder'
        }
        Write-Host 'Use the Mailbox details in Bridge. Do not enter the Proton account password.'
        Write-Host 'Entering both fields authorizes one login for the displayed folder. Ctrl+C cancels.'
        $login = Read-Host 'Bridge username (masked)' -AsSecureString
        $secret = Read-Host 'Bridge-generated password (masked)' -AsSecureString
        if ($login.Length -lt 1 -or $login.Length -gt 254 -or $secret.Length -lt 1 -or $secret.Length -gt 256) {
            throw 'Invalid length'
        }
        Write-BridgeRequest (ConvertTo-Json -Compress -InputObject @{
            mailbox = $mailbox
            username = [Net.NetworkCredential]::new('', $login).Password
            password = [Net.NetworkCredential]::new('', $secret).Password
        })
        $stage = 'CHECK'
        $reply = Read-BridgeReply
        if ($reply -cnotmatch '^COUNTS ([0-9]{1,10}) ([0-9]{1,10})$') { throw 'Incomplete' }
        $total = [long]$Matches[1]
        $unread = [long]$Matches[2]
        if ($total -gt 4294967295 -or $unread -gt $total) { throw 'Bad counts' }
        if (-not $worker.WaitForExit(4000) -or $worker.ExitCode -ne 0) { throw 'Incomplete exit' }
        Write-Host "READ-ONLY OK. $total messages, $unread unread. Counts stable across the check."
        Write-Host 'Compare with message counts in Proton Mail. Share only MATCH, MISMATCH or the STOP code.'
    }
    $exitCode = 0
} catch {
    Write-Host "STOP $stage. No retry. Share only this code."
} finally {
    if ($null -ne $phrase) { $phrase.Dispose() }
    if ($null -ne $repeatPhrase) { $repeatPhrase.Dispose() }
    if ($null -ne $login) { $login.Dispose() }
    if ($null -ne $secret) { $secret.Dispose() }
    if ($null -ne $worker) {
        if (-not $worker.HasExited) {
            try { $worker.StandardInput.Close() } catch {}
            if (-not $worker.WaitForExit(2000)) { $worker.Kill() }
        }
        $worker.Dispose()
    }
}
exit $exitCode
