# Start a throwaway Waymark server on a random port inside this clone, run $Body against it, then stop only that process tree.
# Usage in a disposable checkout: . benchmarks\cli-latency\with-server.ps1; With-Server { param($url) ... }
function With-Server([scriptblock]$Body) {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = $listener.LocalEndpoint.Port
  $listener.Stop()
  $oldPort, $oldHeadless = $env:WAYMARK_PORT, $env:WAYMARK_HEADLESS
  $env:WAYMARK_PORT = "$port"; $env:WAYMARK_HEADLESS = '1'
  New-Item -ItemType Directory -Force .wm-test | Out-Null
  $p = Start-Process node -ArgumentList 'dist/index.js' -PassThru -WindowStyle Hidden -RedirectStandardOutput .wm-test\server.out -RedirectStandardError .wm-test\server.err
  $url = "http://127.0.0.1:$port"
  "SERVER PID $($p.Id) $url"
  try {
    for ($i = 0; $i -lt 90; $i++) {
      if ($p.HasExited) { throw 'Server exited; see .wm-test/server.err' }
      if (Select-String -Path .wm-test/server.out -SimpleMatch "Waymark MCP: $url/" -Quiet) {
        & $Body $url
        return
      }
      Start-Sleep -Seconds 1
    }
    throw 'Server not ready'
  } finally {
    if (-not $p.HasExited) { taskkill /PID $p.Id /T /F | Out-Null }
    $env:WAYMARK_PORT, $env:WAYMARK_HEADLESS = $oldPort, $oldHeadless
  }
}
