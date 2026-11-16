# Makes the product wordmark (desktop/ui/icons/<name>-wordmark.svg; NOTIQ since 0.11.0, SYNORA before): the text in
# Century Gothic, letter-spaced, turned into vector outlines with Windows' own text engine, so the app needs no font installed and nothing is downloaded.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/make-wordmark.ps1
param([string]$Text = 'NOTIQ', [string]$Font = 'Century Gothic', [double]$Tracking = 0.2)
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$family = New-Object System.Drawing.FontFamily($Font)
$em = 100.0
$fmt = [System.Drawing.StringFormat]::GenericTypographic
$bmp = New-Object System.Drawing.Bitmap(10, 10)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$measureFont = New-Object System.Drawing.Font($family, [single]$em, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$x = 0.0
$chars = $Text.ToCharArray()
for ($i = 0; $i -lt $chars.Length; $i++) {
  $c = [string]$chars[$i]
  $path.AddString($c, $family, [int][System.Drawing.FontStyle]::Regular, [single]$em, (New-Object System.Drawing.PointF([single]$x, 0)), $fmt)
  $advance = $g.MeasureString($c, $measureFont, (New-Object System.Drawing.PointF(0, 0)), $fmt).Width
  $x += $advance
  if ($i -lt $chars.Length - 1) { $x += $em * $Tracking }
}
$bounds = $path.GetBounds()
$pts = $path.PathPoints
$types = $path.PathTypes
$f = { param($v) [math]::Round($v, 2).ToString([System.Globalization.CultureInfo]::InvariantCulture) }
$ox = $bounds.X; $oy = $bounds.Y
$d = New-Object System.Text.StringBuilder
$i = 0
while ($i -lt $pts.Length) {
  $t = $types[$i] -band 0x07
  $p = $pts[$i]
  if ($t -eq 0) { [void]$d.Append("M$(& $f ($p.X - $ox)) $(& $f ($p.Y - $oy))"); $i++ }
  elseif ($t -eq 1) { [void]$d.Append("L$(& $f ($p.X - $ox)) $(& $f ($p.Y - $oy))"); $i++ }
  else {
    $a = $pts[$i]; $b = $pts[$i + 1]; $c2 = $pts[$i + 2]
    [void]$d.Append("C$(& $f ($a.X - $ox)) $(& $f ($a.Y - $oy)) $(& $f ($b.X - $ox)) $(& $f ($b.Y - $oy)) $(& $f ($c2.X - $ox)) $(& $f ($c2.Y - $oy))")
    $p = $c2; $i += 2; $t = $types[$i] -band 0x07; $i++
    if (($types[$i - 1] -band 0x80) -ne 0) { [void]$d.Append('Z') }
    continue
  }
  if (($types[$i - 1] -band 0x80) -ne 0) { [void]$d.Append('Z') }
}
$w = & $f $bounds.Width; $h = & $f $bounds.Height
$svg = @"
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 $w $h" fill="currentColor" role="img" aria-label="$Text">
  <!-- Wordmark: "$Text" in $Font, tracking $Tracking em, as outlines (made by scripts/make-wordmark.ps1). -->
  <path d="$($d.ToString())"/>
</svg>
"@
$name = $Text.ToLower() + '-wordmark.svg'
$dir = (Resolve-Path (Join-Path $PSScriptRoot '..\desktop\ui\icons')).Path
[System.IO.File]::WriteAllText((Join-Path $dir $name), $svg, (New-Object System.Text.UTF8Encoding($false)))
Write-Output "Wrote desktop/ui/icons/$($Text.ToLower())-wordmark.svg ($w x $h)"
