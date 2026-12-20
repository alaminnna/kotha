$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\release\kotha-chat.exe'
$outDir = Join-Path $PSScriptRoot 'results'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$hubEnv = @{
    MODE = 'hub'
    PORT = '9380'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    TURNSTILE_BYPASS = 'true'
}

function Worker-Env($port, $id, $cap) {
    return @{
        MODE = 'worker'
        PORT = "$port"
        WORKER_ID = $id
        HUB_URL = 'ws://127.0.0.1:9380/internal'
        PUBLIC_URL = "ws://127.0.0.1:$port/ws"
        HUB_SECRET = 'bench-secret-key-at-least-16-chars'
        IP_HASH_SALT = 'bench-salt-1234'
        ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
        CAPACITY = "$cap"
    }
}

function Start-Node($envMap) {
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

function Get-Stats($proc) {
    $proc.Refresh()
    return @{
        rssMB = [math]::Round($proc.WorkingSet64 / 1MB, 2)
        cpuMs = [math]::Round($proc.TotalProcessorTime.TotalMilliseconds, 1)
    }
}

$hub = Start-Node $hubEnv
Start-Sleep -Milliseconds 600
$w1 = Start-Node (Worker-Env 9381 'w1' 3200)
$w2 = Start-Node (Worker-Env 9382 'w2' 3200)
$w3 = Start-Node (Worker-Env 9383 'w3' 3200)
Start-Sleep -Seconds 2

$health = Invoke-RestMethod 'http://127.0.0.1:9380/health'
Write-Host ("3-WORKER HUB HEALTH -> awake={0} capacity={1} util={2}%" -f $health.awake, $health.capacity, $health.util_pct)

$phases = @(
    @{ name = 'phase1_1500'; users = 1500; duration = 10; rampMs = 3500 },
    @{ name = 'phase2_3000'; users = 3000; duration = 10; rampMs = 5500 },
    @{ name = 'phase3_6000'; users = 6000; duration = 12; rampMs = 9500 },
    @{ name = 'phase4_9000'; users = 9000; duration = 12; rampMs = 14000 }
)

$rows = @()
try {
    foreach ($ph in $phases) {
        Start-Sleep -Seconds 3
        $h0 = Get-Stats $hub; $w10 = Get-Stats $w1; $w20 = Get-Stats $w2; $w30 = Get-Stats $w3
        $t0 = [DateTime]::UtcNow

        $outJson = Join-Path $outDir "3w_$($ph.name).json"
        $nodeArgs = @(
            (Join-Path $PSScriptRoot 'full_benchmark.mjs'),
            '--mode', 'load',
            '--users', $ph.users,
            '--duration', $ph.duration,
            '--ramp-ms', $ph.rampMs,
            '--hub-port', '9380',
            '--worker-port', '9381',
            '--out', $outJson
        )
        & node @nodeArgs | Out-Null

        $wallMs = ([DateTime]::UtcNow - $t0).TotalMilliseconds
        $h1 = Get-Stats $hub; $w11 = Get-Stats $w1; $w21 = Get-Stats $w2; $w31 = Get-Stats $w3
        $res = Get-Content $outJson -Raw | ConvertFrom-Json

        $row = [pscustomobject]@{
            phase = $ph.name
            users = $ph.users
            hubRssMB = $h1.rssMB
            hubCpu01Pct = [math]::Round((($h1.cpuMs - $h0.cpuMs) / [math]::Max(1, $wallMs)) * 1000, 1)
            w1RssMB = $w11.rssMB
            w1Cpu01Pct = [math]::Round((($w11.cpuMs - $w10.cpuMs) / [math]::Max(1, $wallMs)) * 1000, 1)
            w2RssMB = $w21.rssMB
            w2Cpu01Pct = [math]::Round((($w21.cpuMs - $w20.cpuMs) / [math]::Max(1, $wallMs)) * 1000, 1)
            w3RssMB = $w31.rssMB
            w3Cpu01Pct = [math]::Round((($w31.cpuMs - $w30.cpuMs) / [math]::Max(1, $wallMs)) * 1000, 1)
            matchP50 = $res.matchMs.p50
            matchP95 = $res.matchMs.p95
            msgP50 = $res.msgMs.p50
            msgP95 = $res.msgMs.p95
            msgsPerSec = $res.msgsPerSec
            errorRatePct = $res.errorRatePct
        }
        $rows += $row
        Write-Host ("{0} ({1} VU): match={2}/{3}ms | msg={4}/{5}ms | rate={6}/s | H={7}MB/{8}% | W1={9}MB/{10}% | W2={11}MB/{12}% | W3={13}MB/{14}% | err={15}%" -f `
            $ph.name, $row.users, $row.matchP50, $row.matchP95, $row.msgP50, $row.msgP95, $row.msgsPerSec, `
            $row.hubRssMB, $row.hubCpu01Pct, $row.w1RssMB, $row.w1Cpu01Pct, $row.w2RssMB, $row.w2Cpu01Pct, `
            $row.w3RssMB, $row.w3Cpu01Pct, $row.errorRatePct)
    }

    $summaryPath = Join-Path $outDir '3worker_9k_benchmark.json'
    $rows | ConvertTo-Json -Depth 6 | Set-Content -Path $summaryPath -Encoding UTF8
    Write-Host "`nSaved $summaryPath"
}
finally {
    foreach ($p in @($hub, $w1, $w2, $w3)) {
        if ($p -and -not $p.HasExited) { $p.Kill() }
    }
}
