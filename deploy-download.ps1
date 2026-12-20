$ErrorActionPreference = 'Stop'
$base = 'https://raw.githubusercontent.com/1l1l201/fantasy-update/main'
$dst  = 'C:/fantasy-auth'

# 1. backup existing server.js (do not touch data.json / backup)
$oldJs = Join-Path $dst 'server.js'
$bakJs = Join-Path $dst 'server.js.pre-20261220c'
if ((Test-Path $oldJs) -and -not (Test-Path $bakJs)) {
    Copy-Item -LiteralPath $oldJs -Destination $bakJs
    Write-Output "BACKUP server.js -> server.js.pre-20261220c"
}

# 2. download server.js
Invoke-WebRequest "$base/server.js" -UseBasicParsing -TimeoutSec 30 -OutFile $oldJs
Write-Output "DOWNLOADED server.js"

# 3. download update files
$files = @('Fantasy.dll','Fantasy_Win7.dll','version.txt','version_win7.txt')
foreach ($f in $files) {
    $out = Join-Path (Join-Path $dst 'update') $f
    Invoke-WebRequest "$base/update/$f" -UseBasicParsing -TimeoutSec 60 -OutFile $out
    Write-Output "DOWNLOADED update/$f"
}

# 4. verify size + sha256
Write-Output '--- verify ---'
$check = @($oldJs) + ($files | ForEach-Object { Join-Path (Join-Path $dst 'update') $_ })
foreach ($p in $check) {
    $h = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
    $len = (Get-Item -LiteralPath $p).Length
    Write-Output ("{0}  {1}  {2}" -f $p, $len, $h)
}

# 5. restart service
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'server\.js' }
foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force; Write-Output ("KILLED node PID=" + $p.ProcessId) }
Start-Sleep -Seconds 2
Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'C:/fantasy-auth/run.bat' -WorkingDirectory $dst
Write-Output 'STARTED run.bat'

# 6. loopback verify
$ok = $false
for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 2
    try {
        $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/api/ping' -TimeoutSec 3
        if ($r.ok) { $ok = $true; Write-Output ("PING ok: " + ($r | ConvertTo-Json -Compress)); break }
    } catch { Write-Output ("ping retry $i") }
}
if (-not $ok) { throw 'service did not respond after restart' }
