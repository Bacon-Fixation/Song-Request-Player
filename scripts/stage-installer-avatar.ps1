$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$avatarPath = Join-Path $PSScriptRoot '../build/developer-avatar.bmp'
if (Test-Path -LiteralPath $avatarPath) { exit 0 }
$download = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
try {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/Bacon-Fixation.png?size=96' -OutFile $download
    $avatar = [Drawing.Image]::FromFile($download)
    try {
        $bitmap = New-Object Drawing.Bitmap($avatar, 32, 32)
        try { $bitmap.Save($avatarPath, [Drawing.Imaging.ImageFormat]::Bmp) }
        finally { $bitmap.Dispose() }
    } finally { $avatar.Dispose() }
} finally {
    if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download }
}
