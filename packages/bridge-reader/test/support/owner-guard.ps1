# Unit test the launcher functions without executing the operator script.
# No connection, credentials, process discovery or elevation.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot '..\..\scripts\Check-Bridge.ps1'
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Parse error' }
$wanted = @('Assert-SignedProgram', 'Assert-ReaderSource', 'Get-BridgeOwner', 'Confirm-BridgeOwner')
$functions = @($ast.EndBlock.Statements | Where-Object {
    $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -in $wanted
})
if ($functions.Count -ne $wanted.Count) { throw 'Missing guard' }
foreach ($fn in $functions) { . ([scriptblock]::Create($fn.Extent.Text)) }

function Get-NetTCPConnection($State,$LocalAddress,$LocalPort,$RemoteAddress,$RemotePort) {
    if ($State -ne 'Established' -or $LocalAddress -ne '127.0.0.1' -or $RemoteAddress -ne $LocalAddress) {
        throw 'Unexpected query'
    }
    if ($LocalPort -eq 1143 -and $RemotePort -eq 50000) {
        $script:round++
        if ($scenario -eq 'absent') { return }
        if ($scenario -eq 'duplicate') { [pscustomobject]@{OwningProcess=9} }
        if ($scenario -eq 'changed' -and $round -eq 2) { return [pscustomobject]@{OwningProcess=8} }
        return [pscustomobject]@{OwningProcess=9}
    }
    if ($LocalPort -ne 50000 -or $RemotePort -ne 1143) { throw 'Wrong endpoint' }
    return [pscustomobject]@{OwningProcess=7+[int]($scenario -eq 'foreign')}
}
function Get-Process($Id) {
    if ($Id -ne 9) { throw 'Unexpected owner' }
    $program = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Proton AG\Proton Mail Bridge\bridge.exe'
    if ($scenario -eq 'wrongImage') { $program += '.other' }
    return [pscustomobject]@{Path=$program;HasExited=($scenario -eq 'exited')}
}
function Get-AuthenticodeSignature($LiteralPath) {
    if ($LiteralPath -notlike '*\Proton Mail Bridge\bridge.exe') { throw 'Wrong image' }
    $signer = [pscustomobject]@{Publisher='Proton AG'}
    if ($scenario -eq 'wrongSigner') { $signer.Publisher='Other' }
    Add-Member -InputObject $signer -MemberType ScriptMethod -Name GetNameInfo -Value { $this.Publisher }
    $status = 'Valid'
    if ($scenario -eq 'unsigned') { $status = 'NotSigned' }
    return [pscustomobject]@{Status=$status;SignerCertificate=$signer}
}
foreach ($scenario in 'valid','absent','duplicate','foreign','changed','wrongImage','exited','wrongSigner','unsigned') {
    $round = 0
    $accepted = $false
    try { Confirm-BridgeOwner 50000 7; $accepted = $true } catch { }
    if ($accepted -ne ($scenario -eq 'valid')) { throw "Unexpected result for $scenario" }
}
$denied = $false
try { Assert-ReaderSource $path ('0' * 64) } catch { $denied = $true }
if (-not $denied) { throw 'Accepted unexpected source' }
Write-Output 'Owner guards passed'
