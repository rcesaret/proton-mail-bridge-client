# Windows PowerShell 5.1. Dot-source from the trusted local launcher.
# The worker supplies text for one operation. Never interpret it as markup.
function Get-MailConsentPreview([string]$Kind, [string]$Preview) {
    # 196608 bytes is the worker's 262144-byte base64 frame limit.
    if ($Kind -cnotmatch '\A(?:SEND|PURGE)\z' -or $Preview.Length -gt 196608 -or
        [string]::IsNullOrWhiteSpace($Preview)) { throw 'Invalid review' }
    $bytes = [Text.UTF8Encoding]::new($false, $true).GetByteCount($Preview)
    if ($bytes -gt 196608) { throw 'Invalid review size' }

    # Keep the worker's existing escapes. Only LF is a structural newline.
    # Expose residual controls, bidi overrides, invisible separators and tags.
    $unsafe = '(?![ \n])[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Z}\u034F\u115F\u1160\u3164\uFFA0]|[\uD800-\uDBFF][\uDC00-\uDFFF]'
    $visible = [regex]::Replace($Preview, $unsafe, [Text.RegularExpressions.MatchEvaluator]{
        param($m)
        if ($m.Length -eq 1) { return '\u{0:X4}' -f [int][char]$m.Value }
        $code = [char]::ConvertToUtf32($m.Value, 0)
        $category = [Globalization.CharUnicodeInfo]::GetUnicodeCategory($m.Value, 0)
        if ($category -in 'Format','OtherNotAssigned','PrivateUse' -or $code -ge 0xE0000) {
            return '\U{0:X8}' -f $code
        }
        return $m.Value
    })
    return [pscustomobject]@{
        Text = $visible.Replace([string][char]10, [Environment]::NewLine)
        Bytes = $bytes
        Lines = 1 + [regex]::Matches($Preview, '\n').Count
    }
}

function Set-MailPreviewText($Box, [string]$Text) {
    # Wrap visually only. The approval check compares the original line breaks.
    $Box.Multiline = $true
    $Box.WordWrap = $true
    $Box.ScrollBars = 'Vertical'
    $Box.ReadOnly = $true
    $Box.ShortcutsEnabled = $false
    $Box.MaxLength = $Text.Length
    $Box.Text = $Text
}

function Test-MailConsentDecision([bool]$Approved, [bool]$Reviewed, [long]$Elapsed,
                                  [string]$Expected, [string]$Displayed) {
    return ($Approved -and $Reviewed -and $Elapsed -ge 0 -and $Elapsed -lt 55000 -and
        $Expected.Length -gt 0 -and [string]::Equals($Expected, $Displayed, [StringComparison]::Ordinal))
}

function Test-MailDenyKey($KeyCode) {
    # The Enter enum value can stringify as Return in .NET Framework.
    return ($KeyCode -eq [Windows.Forms.Keys]::Enter -or $KeyCode -eq [Windows.Forms.Keys]::Escape)
}

function Confirm-MailAction([string]$Kind, [string]$Preview) {
    $ErrorActionPreference = 'Stop'
    $window = $timer = $titleFont = $mono = $null
    $allow = $false
    try {
        $content = Get-MailConsentPreview $Kind $Preview
        if (-not [Environment]::UserInteractive -or (Test-Path variable:PSSenderInfo) -or
            [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') { return $false }
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        $send = $Kind -ceq 'SEND'
        $window = [Windows.Forms.Form]::new()
        $window.Text = 'Proton Mail  |  Local approval'
        $window.Font = [Drawing.SystemFonts]::MessageBoxFont
        $window.AutoScaleMode = 'Font'
        $window.StartPosition = 'CenterScreen'
        $window.MinimumSize = [Drawing.Size]::new(660, 460)
        $window.ClientSize = [Drawing.Size]::new(900, 650)
        $window.MinimizeBox = $false
        $window.TopMost = $true
        $window.KeyPreview = $true

        $layout = [Windows.Forms.TableLayoutPanel]::new()
        $layout.Dock = 'Fill'
        $layout.Padding = [Windows.Forms.Padding]::new(18)
        $layout.ColumnCount = 1
        $layout.RowCount = 6
        $window.Controls.Add($layout)
        for ($i = 0; $i -lt 6; $i++) {
            $row = [Windows.Forms.RowStyle]::new()
            if ($i -eq 3) { $row.SizeType = 'Percent'; $row.Height = 100 }
            else { $row.SizeType = 'AutoSize' }
            $null = $layout.RowStyles.Add($row)
        }
        $title = [Windows.Forms.Label]::new()
        $titleFont = [Drawing.Font]::new($window.Font.FontFamily, 15, [Drawing.FontStyle]::Bold)
        $title.Font = $titleFont
        $title.AutoSize = $true
        $title.Text = if ($send) { 'Send this message now?' } else { 'Permanently delete this message?' }
        $title.ForeColor = if ($send) { [Drawing.Color]::MidnightBlue } else { [Drawing.Color]::DarkRed }
        $layout.Controls.Add($title, 0, 0)

        $notice = [Windows.Forms.Label]::new()
        $notice.AutoSize = $true
        $notice.Dock = 'Fill'
        $notice.Margin = [Windows.Forms.Padding]::new(3, 7, 3, 8)
        $notice.Text = if ($send) {
            'Check all recipients, including Cc and Bcc, the subject and the full body. Approval sends this email once.'
        } else {
            'Check the message identifiers and headers. Approval permanently removes this one message from Trash.'
        }
        $layout.Controls.Add($notice, 0, 1)

        $summary = [Windows.Forms.Label]::new()
        $summary.AutoSize = $true
        $summary.Dock = 'Fill'
        $summary.Text = 'Untrusted preview  |  {0:N0} UTF-8 bytes  |  {1:N0} lines  |  Control characters are escaped.' -f $content.Bytes, $content.Lines
        $layout.Controls.Add($summary, 0, 2)
        $box = [Windows.Forms.TextBox]::new()
        $mono = [Drawing.Font]::new('Consolas', 10)
        $box.Font = $mono
        $box.Dock = 'Fill'
        $box.BackColor = [Drawing.SystemColors]::Window
        Set-MailPreviewText $box $content.Text
        $layout.Controls.Add($box, 0, 3)

        $review = [Windows.Forms.CheckBox]::new()
        $review.AutoSize = $true
        $review.Margin = [Windows.Forms.Padding]::new(3, 9, 3, 9)
        $review.Text = 'I reviewed the entire preview and recognize this request.'
        $layout.Controls.Add($review, 0, 4)

        $bar = [Windows.Forms.FlowLayoutPanel]::new()
        $bar.AutoSize = $true
        $bar.Dock = 'Fill'
        $bar.FlowDirection = 'RightToLeft'
        $layout.Controls.Add($bar, 0, 5)
        $deny = [Windows.Forms.Button]::new()
        $deny.Text = 'Deny'
        $deny.DialogResult = 'Cancel'
        $approve = [Windows.Forms.Button]::new()
        $approve.Text = if ($send) { 'Send once' } else { 'Delete permanently' }
        $approve.Enabled = $false
        foreach ($button in $deny, $approve) {
            $button.AutoSize = $true
            $button.Padding = [Windows.Forms.Padding]::new(12, 4, 12, 4)
            $bar.Controls.Add($button)
        }
        $countdown = [Windows.Forms.Label]::new()
        $countdown.AutoSize = $true
        $countdown.Margin = [Windows.Forms.Padding]::new(3, 12, 12, 3)
        $countdown.Text = 'Auto-deny in 55 s'
        $bar.Controls.Add($countdown)
        $window.CancelButton = $deny
        $window.AcceptButton = $deny
        $window.ActiveControl = $deny

        $clock = [Diagnostics.Stopwatch]::new()
        $timer = [Windows.Forms.Timer]::new()
        $timer.Interval = 200
        $timer.Add_Tick({
            $remaining = 55000 - $clock.ElapsedMilliseconds
            if ($remaining -le 0) { $window.DialogResult = 'Cancel'; return }
            $countdown.Text = 'Auto-deny in {0} s' -f [Math]::Ceiling($remaining / 1000)
        })
        $window.Add_Shown({
            # Force a native readback after handle creation. Never present a
            # partial preview for approval, even on older Windows edit controls.
            if (-not [string]::Equals($content.Text, $box.Text, [StringComparison]::Ordinal)) {
                $window.DialogResult = 'Cancel'
            }
        })
        $review.Add_CheckedChanged({ $approve.Enabled = $review.Checked })
        # A focused WinForms button can consume Enter before the form's
        # AcceptButton. Treat that key as input so KeyDown always denies it.
        $approve.Add_PreviewKeyDown({
            param($source, $key)
            if (Test-MailDenyKey $key.KeyCode) { $key.IsInputKey = $true }
        })
        $window.Add_KeyDown({
            param($source, $key)
            if (Test-MailDenyKey $key.KeyCode) {
                $key.SuppressKeyPress = $true
                $window.DialogResult = 'Cancel'
            }
        })
        $approve.Add_Click({
            if (Test-MailConsentDecision $true $review.Checked $clock.ElapsedMilliseconds $content.Text $box.Text) {
                $window.DialogResult = 'OK'
            } else { $window.DialogResult = 'Cancel' }
        })
        $clock.Start()
        $timer.Start()
        $result = $window.ShowDialog()
        $allow = Test-MailConsentDecision ($result -eq 'OK') $review.Checked $clock.ElapsedMilliseconds $content.Text $box.Text
    } catch { $allow = $false }
    finally {
        foreach ($resource in $timer, $window, $mono, $titleFont) {
            if ($null -ne $resource) {
                try { $resource.Dispose() } catch { $allow = $false }
            }
        }
    }
    return $allow
}
