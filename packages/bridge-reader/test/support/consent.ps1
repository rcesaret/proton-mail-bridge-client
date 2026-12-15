# Synthetic tests for Windows PowerShell 5.1. Never instantiate controls or
# call the dialog. Use an inert object for preview control settings.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot '..\..\scripts\Mail-Consent.ps1'
$tokens = $errors = $null
$tree = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
if ($errors.Count -ne 0) { throw 'Invalid source' }
foreach ($node in $tree.EndBlock.Statements) {
    if ($node -isnot [Management.Automation.Language.FunctionDefinitionAst]) { throw 'Unexpected initialization' }
}
. $path
function Assert-Consent([bool]$Pass) {
    if (-not $Pass) { throw ('Review assertion failed at line ' + $MyInvocation.ScriptLineNumber) }
}
function Assert-InvalidReview([string]$Kind, [string]$Text) {
    $failed = $false
    try { $null = Get-MailConsentPreview $Kind $Text } catch { $failed = $true }
    Assert-Consent $failed
}

foreach ($kind in 'send','Purge','SEND ',('SEND' + [char]0),'APPROVE','') {
    Assert-InvalidReview $kind 'fixture'
}
Assert-InvalidReview 'SEND' ''
Assert-InvalidReview 'PURGE' '   '
Assert-InvalidReview 'SEND' ([string][char]0xD800)
Assert-InvalidReview 'SEND' ('x' * 196609)
Assert-InvalidReview 'SEND' ([string][char]0x20AC * 65537)
$limit = Get-MailConsentPreview 'SEND' ('x' * 196608)
Assert-Consent ($limit.Bytes -eq 196608 -and $limit.Text.Length -eq $limit.Bytes)
$first = 'To: fixture@example.invalid   <html>  &  https://example.invalid  \u202e'
$second = '| ' + [char]0x00F1 + [char]::ConvertFromUtf32(0x1F4E8)
$plain = $first + [char]10 + $second
$visible = Get-MailConsentPreview 'SEND' $plain
Assert-Consent ($visible.Lines -eq 2 -and $visible.Bytes -eq [Text.Encoding]::UTF8.GetByteCount($plain))
Assert-Consent ([string]::Equals($visible.Text, $first + [Environment]::NewLine + $second, [StringComparison]::Ordinal))
$box = [pscustomobject]@{
    Multiline = $false
    WordWrap = $false
    ScrollBars = 'None'
    ReadOnly = $false
    ShortcutsEnabled = $true
    MaxLength = 0
    Text = ''
}
$long = Get-MailConsentPreview 'SEND' ($plain + [char]10 + '| ' + ('x' * 16000))
Set-MailPreviewText $box $long.Text
Assert-Consent ($box.Multiline -and $box.WordWrap -and $box.ScrollBars -ceq 'Vertical')
Assert-Consent ($box.ReadOnly -and -not $box.ShortcutsEnabled -and $box.MaxLength -eq $long.Text.Length)
Assert-Consent (Test-MailConsentDecision $true $true 1 $long.Text $box.Text)
$unsafe = 'fixture' + [char]0 + [char]9 + [char]13 + [char]0x202E + [char]0x2069 + [char]0x2028 +
    [char]0xFEFF + [char]0x200B + [char]::ConvertFromUtf32(0xE0061) + 'tail'
$purge = Get-MailConsentPreview 'PURGE' $unsafe
Assert-Consent ($purge.Text -ceq 'fixture\u0000\u0009\u000D\u202E\u2069\u2028\uFEFF\u200B\U000E0061tail')
Assert-Consent (Test-MailConsentDecision $true $true 54999 'all' 'all')
Assert-Consent (-not (Test-MailConsentDecision $false $true 1 'all' 'all'))
Assert-Consent (-not (Test-MailConsentDecision $true $false 1 'all' 'all'))
Assert-Consent (-not (Test-MailConsentDecision $true $true 55000 'all' 'all'))
Assert-Consent (-not (Test-MailConsentDecision $true $true 4 'all' 'al'))
Assert-Consent (-not (Test-MailConsentDecision $true $true 4 'all' ('all' + [char]0)))
Assert-Consent (-not (Test-MailConsentDecision $true $true 4 '' ''))
Add-Type -AssemblyName System.Windows.Forms
Assert-Consent (Test-MailDenyKey ([Windows.Forms.Keys]::Enter))
Assert-Consent (Test-MailDenyKey ([Windows.Forms.Keys]::Return))
Assert-Consent (Test-MailDenyKey ([Windows.Forms.Keys]::Escape))
Assert-Consent (-not (Test-MailDenyKey ([Windows.Forms.Keys]::Tab)))
Write-Output 'Synthetic consent rules passed'
