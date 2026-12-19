$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\release\kotha-chat.exe'
$outDir = Join-Path $PSScriptRoot 'results'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$binSizeMB = [math]::Round((Get-Item $bin).Length / 1MB, 2)
Write-Host "Release binary: $bin ($binSizeMB MB)"

$hubEnv = @{
    MODE = 'hub'
    PORT = '9180'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    TURNSTILE_BYPASS = 'true'
}
$workerEnv = @{
    MODE = 'worker'
    PORT = '9181'
    WORKER_ID = 'bench-w1'
    HUB_URL = 'ws://127.0.0.1:9180/internal'
    PUBLIC_URL = 'ws://127.0.0.1:9181/ws'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    CAPACITY = '5000'
}

function Start-KothaProcess($envMap) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $bin
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $false
    $psi.RedirectStandardError = $false
    foreach ($k in $envMap.Keys) { $psi.EnvironmentVariables[$k] = $envMap[$k] }
    $p = [System.Diagnostics.Process]::Start($psi)
    try { $p.ProcessorAffinity = [IntPtr]1 } catch {}
    return $p
}

function Get-ProcStats($proc) {
    $proc.Refresh()
    return @{
        rssMB = [math]::Round($proc.WorkingSet64 / 1MB, 2)
        cpuMs = [math]::Round($proc.TotalProcessorTime.TotalMilliseconds, 1)
    }
}

$hub = Start-KothaProcess $hubEnv
$worker = Start-KothaProcess $workerEnv
Start-Sleep -Seconds 2

$idleHub = Get-ProcStats $hub
$idleWorker = Get-ProcStats $worker
Write-Host "IDLE -> Hub RSS: $($idleHub.rssMB) MB | Worker RSS: $($idleWorker.rssMB) MB"

$phases = @(
    @{ name = 'smoke_2_users'; users = 2;    duration = 3;  rampMs = 100;  mode = 'smoke'; sameIp = $true  },
    @{ name = 'phase1_100';    users = 100;  duration = 12; rampMs = 1500; mode = 'load';  sameIp = $false },
    @{ name = 'phase2_500';    users = 500;  duration = 12; rampMs = 2500; mode = 'load';  sameIp = $false },
    @{ name = 'phase3_1500';   users = 1500; duration = 12; rampMs = 4500; mode = 'load';  sameIp = $false },
    @{ name = 'churn_200';     users = 200;  duration = 14; rampMs = 1500; mode = 'churn'; sameIp = $false }
)

$allResults = @()
try {
    foreach ($ph in $phases) {
        Start-Sleep -Seconds 2
        $h0 = Get-ProcStats $hub
        $w0 = Get-ProcStats $worker
        $t0 = [DateTime]::UtcNow

        $outJson = Join-Path $outDir "full_$($ph.name).json"
        Write-Host "`n--- Running $($ph.name) (users=$($ph.users), mode=$($ph.mode)) ---"
        $nodeArgs = @(
            (Join-Path $PSScriptRoot 'full_benchmark.mjs'),
            '--mode', $ph.mode,
            '--users', $ph.users,
            '--duration', $ph.duration,
            '--ramp-ms', $ph.rampMs,
            '--hub-port', '9180',
            '--worker-port', '9181',
            '--out', $outJson
        )
        if ($ph.sameIp) { $nodeArgs += '--same-ip' }
        & node @nodeArgs | Out-Null

        $wallMs = ([DateTime]::UtcNow - $t0).TotalMilliseconds
        $h1 = Get-ProcStats $hub
        $w1 = Get-ProcStats $worker
        $hubCpu1 = [math]::Round((($h1.cpuMs - $h0.cpuMs) / [math]::Max(1, $wallMs)) * 100, 2)
        $wrkCpu1 = [math]::Round((($w1.cpuMs - $w0.cpuMs) / [math]::Max(1, $wallMs)) * 100, 2)

        $res = Get-Content $outJson -Raw | ConvertFrom-Json
        $row = [pscustomobject]@{
            phase = $ph.name
            users = $ph.users
            rooms = $res.targetRooms
            hubRssMB = $h1.rssMB
            hubCpu01Pct = [math]::Round($hubCpu1 * 10, 1)
            workerRssMB = $w1.rssMB
            workerCpu01Pct = [math]::Round($wrkCpu1 * 10, 1)
            workerKbPerConn = [math]::Round((($w1.rssMB - $idleWorker.rssMB) * 1024) / [math]::Max(1, $ph.users), 2)
            connectMs = $res.connectMs
            matchMs = $res.matchMs
            workerJoinMs = $res.workerJoinMs
            typingMs = $res.typingMs
            msgMs = $res.msgMs
            replyMs = $res.replyMs
            reactMs = $res.reactMs
            rematchMs = $res.rematchMs
            deliveryPct = $res.deliveryPct
            msgsPerSec = $res.msgsPerSec
            errorRatePct = $res.errorRatePct
            counts = $res.counts
        }
        $allResults += $row
        Write-Host ("{0}: match p95={1}ms | msg p95={2}ms | reply p95={3}ms | react p95={4}ms | typing p95={5}ms | wrk={6}MB/{7}% | err={8}%" -f `
            $ph.name, $row.matchMs.p95, $row.msgMs.p95, $row.replyMs.p95, $row.reactMs.p95, $row.typingMs.p95, $row.workerRssMB, $row.workerCpu01Pct, $row.errorRatePct)
    }

    Write-Host "`n--- Running safety check ---"
    $safetyOut = Join-Path $outDir 'full_safety.json'
    & node (Join-Path $PSScriptRoot 'full_benchmark.mjs') --mode safety --hub-port 9180 --worker-port 9181 --out $safetyOut
    Start-Sleep -Seconds 2
    $afterHub = Get-ProcStats $hub
    $afterWorker = Get-ProcStats $worker

    $final = [pscustomobject]@{
        binarySizeMB = $binSizeMB
        idleHubRssMB = $idleHub.rssMB
        idleWorkerRssMB = $idleWorker.rssMB
        afterHubRssMB = $afterHub.rssMB
        afterWorkerRssMB = $afterWorker.rssMB
        phases = $allResults
        safety = (Get-Content $safetyOut -Raw | ConvertFrom-Json)
    }
    $finalPath = Join-Path $outDir 'full_benchmark.json'
    $final | ConvertTo-Json -Depth 8 | Set-Content -Path $finalPath -Encoding UTF8
    Write-Host "`nSaved summary to $finalPath"
    Write-Host "AFTER DISCONNECT -> Hub RSS: $($afterHub.rssMB) MB | Worker RSS: $($afterWorker.rssMB) MB"
}
finally {
    if ($hub -and -not $hub.HasExited) { $hub.Kill() }
    if ($worker -and -not $worker.HasExited) { $worker.Kill() }
}
