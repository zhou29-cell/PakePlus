param(
  [int]$Port = 8737
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Definition }

function Get-MimeType([string]$path) {
  switch ([System.IO.Path]::GetExtension($path).ToLower()) {
    '.html' { 'text/html; charset=utf-8' }
    '.htm'  { 'text/html; charset=utf-8' }
    '.css'  { 'text/css; charset=utf-8' }
    '.js'   { 'application/javascript; charset=utf-8' }
    '.json' { 'application/json; charset=utf-8' }
    '.png'  { 'image/png' }
    '.jpg'  { 'image/jpeg' }
    '.jpeg' { 'image/jpeg' }
    '.gif'  { 'image/gif' }
    '.webp' { 'image/webp' }
    '.svg'  { 'image/svg+xml' }
    '.wasm' { 'application/wasm' }
    '.gz'   { 'application/gzip' }
    '.ico'  { 'image/x-icon' }
    '.txt'  { 'text/plain; charset=utf-8' }
    '.pdf'  { 'application/pdf' }
    '.traineddata' { 'application/octet-stream' }
    default { 'application/octet-stream' }
  }
}

$listener = $null
$startedPort = 0
for ($p = $Port; $p -lt ($Port + 40); $p++) {
  try {
    $probe = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
    $probe.Start()
    $listener = $probe
    $startedPort = $p
    break
  } catch {
    if ($probe) { try { $probe.Stop() } catch { } }
    $listener = $null
  }
}

if (-not $listener) {
  Write-Host "No free port found near $Port. Close other instances and retry." -ForegroundColor Red
  Read-Host "Press Enter to exit"
  exit 1
}

$url = "http://127.0.0.1:$startedPort/index.html"
Write-Host ""
Write-Host "  TuWenQuZi (image / PDF chinese text extractor)" -ForegroundColor Green
Write-Host "  Local service: $url"
Write-Host "  Keep this window open. Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

try { Start-Process $url } catch { Write-Host "Please open the URL above manually." -ForegroundColor Yellow }

while ($true) {
  $client = $null
  try {
    $client = $listener.AcceptTcpClient()
  } catch {
    break
  }

  try {
    $client.ReceiveTimeout = 3000
    $client.SendTimeout = 120000
    $stream = $client.GetStream()

    $buffer = New-Object byte[] 8192
    $sb = New-Object System.Text.StringBuilder
    $headEnd = -1

    while ($true) {
      $read = $stream.Read($buffer, 0, $buffer.Length)
      if ($read -le 0) { break }
      [void]$sb.Append([System.Text.Encoding]::ASCII.GetString($buffer, 0, $read))
      $text = $sb.ToString()
      if ($text.IndexOf("`r`n`r`n") -ge 0) { $headEnd = 1; break }
      if ($text.Length -gt 65536) { break }
    }

    if ($headEnd -lt 0) { $client.Close(); continue }

    $head = $sb.ToString()
    $firstLine = ($head -split "`r`n")[0]
    $parts = $firstLine -split ' '
    $method = $parts[0]
    $rawPath = if ($parts.Length -ge 2) { $parts[1] } else { '/' }

    $queryIndex = $rawPath.IndexOf('?')
    if ($queryIndex -ge 0) { $rawPath = $rawPath.Substring(0, $queryIndex) }

    $relPath = [System.Uri]::UnescapeDataString($rawPath).TrimStart('/')
    if ([string]::IsNullOrWhiteSpace($relPath)) { $relPath = 'index.html' }
    $relPath = $relPath.Replace('/', '\')

    $fullPath = [System.IO.Path]::GetFullPath((Join-Path $root $relPath))
    $rootFull = [System.IO.Path]::GetFullPath($root)

    $status = '200 OK'
    $body = $null
    $contentType = 'application/octet-stream'

    if (-not $fullPath.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
      $status = '403 Forbidden'
      $body = [System.Text.Encoding]::UTF8.GetBytes('403 Forbidden')
      $contentType = 'text/plain; charset=utf-8'
    } elseif (-not [System.IO.File]::Exists($fullPath)) {
      $status = '404 Not Found'
      $body = [System.Text.Encoding]::UTF8.GetBytes('404 Not Found')
      $contentType = 'text/plain; charset=utf-8'
    } else {
      $contentType = Get-MimeType $fullPath
    }

    $header = "HTTP/1.1 $status`r`nContent-Type: $contentType`r`nConnection: close`r`nCache-Control: max-age=600`r`n"
    if ($body) {
      $header += "Content-Length: $($body.Length)`r`n`r`n"
    } else {
      $header += "Content-Length: $((Get-Item $fullPath).Length)`r`n`r`n"
    }

    $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
    $stream.Write($headerBytes, 0, $headerBytes.Length)

    if ($method -ne 'HEAD') {
      if ($body) {
        $stream.Write($body, 0, $body.Length)
      } else {
        $fileStream = [System.IO.File]::OpenRead($fullPath)
        try {
          $fileStream.CopyTo($stream, 65536)
        } finally {
          $fileStream.Dispose()
        }
      }
    }
    $stream.Flush()
  } catch {
    # ignore single request errors
  } finally {
    if ($client) { try { $client.Close() } catch { } }
  }
}
