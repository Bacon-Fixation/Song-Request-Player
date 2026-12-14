$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, WindowsBase
$ProgressPreference = 'SilentlyContinue'
foreach ($brand in @('kofi', 'github')) {
    $destination = Join-Path $PSScriptRoot "../build/$brand-button.bmp"
    if (Test-Path -LiteralPath $destination) { continue }

    $response = Invoke-WebRequest -UseBasicParsing "https://cdn.jsdelivr.net/npm/simple-icons@16/icons/$brand.svg"
    [xml]$svg = $response.Content
    $geometry = [Windows.Media.Geometry]::Parse($svg.DocumentElement.FirstChild.GetAttribute('d'))
    $brush = if ($brand -eq 'kofi') { [Windows.Media.Brushes]::Crimson } else { [Windows.Media.Brushes]::Black }
    $visual = New-Object Windows.Media.DrawingVisual
    $drawing = $visual.RenderOpen()
    try {
        $drawing.DrawRectangle([Windows.Media.Brushes]::Magenta, $null, [Windows.Rect]::new(0, 0, 16, 16))
        $drawing.PushTransform([Windows.Media.ScaleTransform]::new(0.6666667, 0.6666667))
        $drawing.DrawGeometry($brush, $null, $geometry)
        $drawing.Pop()
    } finally { $drawing.Close() }

    $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new(16, 16, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
    $bitmap.Render($visual)
    $opaque = [Windows.Media.Imaging.FormatConvertedBitmap]::new($bitmap, [Windows.Media.PixelFormats]::Bgr24, $null, 0)
    $encoder = New-Object Windows.Media.Imaging.BmpBitmapEncoder
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($opaque))
    $stream = [IO.File]::Create($destination)
    try { $encoder.Save($stream) } finally { $stream.Dispose() }
}
