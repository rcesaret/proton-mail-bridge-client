# Windows PowerShell 5.1 or newer. Run directly in your own local console.
# The trust check and the login run on separate connections.
[CmdletBinding()]
param([switch]$CheckOnly)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$stage = 'RUNTIME'
$worker = $null
$login = $null
$secret = $null
$exitCode = 1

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
    if ($reply -cmatch '^STOP (PROBE|OWNER|INPUT|CHECK|CONFIG|CONNECT|STARTTLS|TLS|CAPABILITY|CREDENTIALS|LOGIN|STATUS|EXAMINE|UNSELECT|RECHECK|LOGOUT|TIMEOUT)$') {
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
    Assert-ReaderSource $source '45e391d36917c7ac23ec6cef0c95c044afeac0ebe1c1878c793aa88c0d8da551'
    Assert-ReaderSource (Join-Path $PSScriptRoot '..\src\bridge-connection.mjs') '4d2c6f311a48a01b2170b8c06fa87a2177ed95e58c86d4901f553bb7535e64e5'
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
    $stage = 'PROBE'
    $worker = [Diagnostics.Process]::Start($start)
    $probe = Read-BridgeReply
    if ($probe -cnotmatch '^PEER ([1-9][0-9]{0,4})$') { throw 'Bad connection' }
    $stage = 'OWNER'
    Confirm-BridgeOwner ([int]$Matches[1]) $worker.Id
    Write-BridgeRequest 'VERIFIED'
    if ((Read-BridgeReply) -cne 'READY') { throw 'Not ready' }
    Write-Host 'Verified the signed Proton Mail Bridge process on 127.0.0.1 port 1143 (STARTTLS).'
    if ($CheckOnly) {
        Write-BridgeRequest 'STOP'
        if ((Read-BridgeReply) -cne 'STOPPED') { throw 'Incomplete' }
        if (-not $worker.WaitForExit(4000) -or $worker.ExitCode -ne 0) { throw 'Incomplete exit' }
        Write-Host 'PREFLIGHT OK. No login was attempted.'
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
    if ($null -ne $login) { $login.Dispose() }
    if ($null -ne $secret) { $secret.Dispose() }
    if ($null -ne $worker) {
        if (-not $worker.HasExited) { $worker.Kill() }
        $worker.Dispose()
    }
}
exit $exitCode
