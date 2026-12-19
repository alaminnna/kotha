$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\release\kotha-chat.exe'
$outDir = Join-Path $PSScriptRoot 'results'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$binSizeMB = [math]::Round((Get-Item $bin).Length / 1MB, 2)
Write-Host "Release binary: $bin ($binSizeMB MB)"

$hubEnv = @{
    MODE = 'hub'
    PORT = '9080'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    TURNSTILE_BYPASS = 'true'
}
$workerEnv = @{
    MODE = 'worker'
    PORT = '9081'
    WORKER_ID = 'bench-w1'
    HUB_URL = 'ws://127.0.0.1:9080/internal'
    PUBLIC_URL = 'ws://127.0.0.1:9081/ws'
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
    # Pin to 1 logical CPU core to constrain tightly
    try { $p.ProcessorAffinity = [IntPtr]1 } catch {}
    return $p
}

$hub = Start-KothaProcess $hubEnv
$worker = Start-KothaProcess $workerEnv
Start-Sleep -Seconds 2

function Get-ProcStats($proc) {
    $proc.Refresh()
    return @{
        rssMB = [math]::Round($proc.WorkingSet64 / 1MB, 2)
        cpuMs = [math]::Round($proc.TotalProcessorTime.TotalMilliseconds, 1)
    }
}

$idleHub = Get-ProcStats $hub
$idleWorker = Get-ProcStats $worker
Write-Host "IDLE -> Hub RSS: $($idleHub.rssMB) MB | Worker RSS: $($idleWorker.rssMB) MB"

$phases = @(
    @{ name = 'phase1_100'; users = 100; duration = 15; rampMs = 1500; mode = 'load' },
    @{ name = 'phase2_500'; users = 500; duration = 15; rampMs = 2500; mode = 'load' },
    @{ name = 'phase3_1500'; users = 1500; duration = 15; rampMs = 4500; mode = 'load' },
    @{ name = 'phase4_2500'; users = 2500; duration = 15; rampMs = 6000; mode = 'load' },
    @{ name = 'phase5_3500'; users = 3500; duration = 15; rampMs = 7500; mode = 'load' },
    @{ name = 'churn_200'; users = 200; duration = 12; rampMs = 1500; mode = 'churn' }
)

$allResults = @()
try {
    foreach ($ph in $phases) {
        Start-Sleep -Seconds 2
        $h0 = Get-ProcStats $hub
        $w0 = Get-ProcStats $worker
        $t0 = [DateTime]::UtcNow

        $outJson = Join-Path $outDir "$($ph.name).json"
        Write-Host "`n--- Running $($ph.name) (users=$($ph.users), mode=$($ph.mode)) ---"
        node (Join-Path $PSScriptRoot 'load_test.mjs') `
            --mode $ph.mode `
            --users $ph.users `
            --duration $ph.duration `
            --ramp-ms $ph.rampMs `
            --hub-port 9080 `
            --worker-port 9081 `
            --out $outJson | Out-Null

        $wallMs = ([DateTime]::UtcNow - $t0).TotalMilliseconds
        $h1 = Get-ProcStats $hub
        $w1 = Get-ProcStats $worker
        $hubCpuPct1Core = [math]::Round((($h1.cpuMs - $h0.cpuMs) / [math]::Max(1, $wallMs)) * 100, 2)
        $wrkCpuPct1Core = [math]::Round((($w1.cpuMs - $w0.cpuMs) / [math]::Max(1, $wallMs)) * 100, 2)

        $load = Get-Content $outJson -Raw | ConvertFrom-Json
        $row = [pscustomobject]@{
            phase = $ph.name
            users = $ph.users
            rooms = $load.targetRooms
            hubRssMB = $h1.rssMB
            hubCpu1CorePct = $hubCpuPct1Core
            hubCpu01CapPct = [math]::Round($hubCpuPct1Core * 10, 1)
            workerRssMB = $w1.rssMB
            workerCpu1CorePct = $wrkCpuPct1Core
            workerCpu01CapPct = [math]::Round($wrkCpuPct1Core * 10, 1)
            workerKbPerConn = [math]::Round((($w1.rssMB - $idleWorker.rssMB) * 1024) / [math]::Max(1, $ph.users), 2)
            matchP50 = $load.matchLatencyMs.p50
            matchP95 = $load.matchLatencyMs.p95
            matchP99 = $load.matchLatencyMs.p99
            msgP50 = $load.msgLatencyMs.p50
            msgP95 = $load.msgLatencyMs.p95
            msgP99 = $load.msgLatencyMs.p99
            msgsPerSec = $load.msgsPerSec
            msgsRelayed = $load.msgsRelayed
            nextSent = $load.nextSent
            errorRatePct = $load.errorRatePct
            handshakeFailures = $load.handshakeFailures
            unexpectedDisconnects = $load.unexpectedDisconnects
        }
        $allResults += $row
        $row | ConvertTo-Json -Compress | Write-Host
    }

    Write-Host "`n--- Running safety check ---"
    $safetyOut = Join-Path $outDir 'safety.json'
    node (Join-Path $PSScriptRoot 'load_test.mjs') --mode safety --hub-port 9080 --worker-port 9081 --out $safetyOut
    Start-Sleep -Seconds 3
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
    $finalPath = Join-Path $outDir 'summary.json'
    $final | ConvertTo-Json -Depth 6 | Set-Content -Path $finalPath -Encoding UTF8
    Write-Host "`nSaved summary to $finalPath"
    Write-Host "AFTER DISCONNECT -> Hub RSS: $($afterHub.rssMB) MB | Worker RSS: $($afterWorker.rssMB) MB"
}
finally {
    if ($hub -and -not $hub.HasExited) { $hub.Kill() }
    if ($worker -and -not $worker.HasExited) { $worker.Kill() }
}
