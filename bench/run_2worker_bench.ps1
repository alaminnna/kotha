$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\release\kotha-chat.exe'
$outDir = Join-Path $PSScriptRoot 'results'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$hubEnv = @{
    MODE = 'hub'
    PORT = '9280'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    TURNSTILE_BYPASS = 'true'
}
$w1Env = @{
    MODE = 'worker'
    PORT = '9281'
    WORKER_ID = 'bench-w1'
    HUB_URL = 'ws://127.0.0.1:9280/internal'
    PUBLIC_URL = 'ws://127.0.0.1:9281/ws'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    CAPACITY = '2200'
}
$w2Env = @{
    MODE = 'worker'
    PORT = '9282'
    WORKER_ID = 'bench-w2'
    HUB_URL = 'ws://127.0.0.1:9280/internal'
    PUBLIC_URL = 'ws://127.0.0.1:9282/ws'
    HUB_SECRET = 'bench-secret-key-at-least-16-chars'
    IP_HASH_SALT = 'bench-salt-1234'
    ALLOWED_ORIGIN = 'http://127.0.0.1:5500'
    CAPACITY = '2200'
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
$w1 = Start-Node $w1Env
$w2 = Start-Node $w2Env
Start-Sleep -Seconds 2

$health = Invoke-RestMethod 'http://127.0.0.1:9280/health'
Write-Host ("2-WORKER HUB HEALTH -> awake={0} capacity={1} util={2}%" -f $health.awake, $health.capacity, $health.util_pct)

$idleH = Get-Stats $hub
$idleW1 = Get-Stats $w1
$idleW2 = Get-Stats $w2
Write-Host ("IDLE RSS -> Hub: {0} MB | W1: {1} MB | W2: {2} MB" -f $idleH.rssMB, $idleW1.rssMB, $idleW2.rssMB)

$phases = @(
    @{ name = 'smoke_2_users'; users = 2;    duration = 3;  rampMs = 100;  mode = 'smoke'; sameIp = $true  },
    @{ name = 'phase1_100';    users = 100;  duration = 12; rampMs = 1500; mode = 'load';  sameIp = $false },
    @{ name = 'phase2_500';    users = 500;  duration = 12; rampMs = 2500; mode = 'load';  sameIp = $false },
    @{ name = 'phase3_1500';   users = 1500; duration = 12; rampMs = 4500; mode = 'load';  sameIp = $false },
    @{ name = 'churn_200';     users = 200;  duration = 14; rampMs = 1500; mode = 'churn'; sameIp = $false }
)

$rows = @()
try {
    foreach ($ph in $phases) {
        Start-Sleep -Seconds 2
        $h0 = Get-Stats $hub; $w10 = Get-Stats $w1; $w20 = Get-Stats $w2
        $t0 = [DateTime]::UtcNow

        $outJson = Join-Path $outDir "2w_$($ph.name).json"
        $nodeArgs = @(
            (Join-Path $PSScriptRoot 'full_benchmark.mjs'),
            '--mode', $ph.mode,
            '--users', $ph.users,
            '--duration', $ph.duration,
            '--ramp-ms', $ph.rampMs,
            '--hub-port', '9280',
            '--worker-port', '9281',
            '--out', $outJson
        )
        if ($ph.sameIp) { $nodeArgs += '--same-ip' }
        & node @nodeArgs | Out-Null

        $wallMs = ([DateTime]::UtcNow - $t0).TotalMilliseconds
        $h1 = Get-Stats $hub; $w11 = Get-Stats $w1; $w21 = Get-Stats $w2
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
            matchP50 = $res.matchMs.p50
            matchP95 = $res.matchMs.p95
            msgP50 = $res.msgMs.p50
            msgP95 = $res.msgMs.p95
            replyP95 = $res.replyMs.p95
            reactP95 = $res.reactMs.p95
            rematchP50 = $res.rematchMs.p50
            rematchP95 = $res.rematchMs.p95
            msgsPerSec = $res.msgsPerSec
            errorRatePct = $res.errorRatePct
        }
        $rows += $row
        Write-Host ("{0}: match={1}/{2}ms | msg={3}/{4}ms | rematch={5}/{6}ms | W1={7}MB/{8}% | W2={9}MB/{10}% | err={11}%" -f `
            $ph.name, $row.matchP50, $row.matchP95, $row.msgP50, $row.msgP95, $row.rematchP50, $row.rematchP95, `
            $row.w1RssMB, $row.w1Cpu01Pct, $row.w2RssMB, $row.w2Cpu01Pct, $row.errorRatePct)
    }

    $summaryPath = Join-Path $outDir '2worker_benchmark.json'
    $rows | ConvertTo-Json -Depth 6 | Set-Content -Path $summaryPath -Encoding UTF8
    Write-Host "`nSaved $summaryPath"
}
finally {
    if ($hub -and -not $hub.HasExited) { $hub.Kill() }
    if ($w1 -and -not $w1.HasExited) { $w1.Kill() }
    if ($w2 -and -not $w2.HasExited) { $w2.Kill() }
}
