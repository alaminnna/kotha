$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\release\kotha-chat.exe'
$outDir = Join-Path $PSScriptRoot 'results'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$hubEnv = @{
    MODE = 'hub'
    PORT = '9480'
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
        HUB_URL = 'ws://127.0.0.1:9480/internal'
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
$w1 = Start-Node (Worker-Env 9481 'w1' 8000)
$w2 = Start-Node (Worker-Env 9482 'w2' 8000)
$w3 = Start-Node (Worker-Env 9483 'w3' 8000)
Start-Sleep -Seconds 2

$phases = @(
    @{ name = 'limit_10500'; users = 10500; duration = 12; rampMs = 18000 },
    @{ name = 'limit_12000'; users = 12000; duration = 12; rampMs = 22000 },
    @{ name = 'limit_14000'; users = 14000; duration = 12; rampMs = 28000 }
)

$rows = @()
try {
    foreach ($ph in $phases) {
        Start-Sleep -Seconds 4
        $h0 = Get-Stats $hub; $w10 = Get-Stats $w1; $w20 = Get-Stats $w2; $w30 = Get-Stats $w3
        $t0 = [DateTime]::UtcNow

        $outJson = Join-Path $outDir "lim_$($ph.name).json"
        $nodeArgs = @(
            (Join-Path $PSScriptRoot 'full_benchmark.mjs'),
            '--mode', 'load',
            '--users', $ph.users,
            '--duration', $ph.duration,
            '--ramp-ms', $ph.rampMs,
            '--hub-port', '9480',
            '--worker-port', '9481',
            '--out', $outJson
        )
        & node @nodeArgs | Out-Null

        $wallMs = ([DateTime]::UtcNow - $t0).TotalMilliseconds
        $h1 = Get-Stats $hub; $w11 = Get-Stats $w1; $w21 = Get-Stats $w2; $w31 = Get-Stats $w3
        $res = Get-Content $outJson -Raw | ConvertFrom-Json

        $avgWRss = [math]::Round(($w11.rssMB + $w21.rssMB + $w31.rssMB) / 3, 2)
        $avgWCpu = [math]::Round((($w11.cpuMs - $w10.cpuMs) + ($w21.cpuMs - $w20.cpuMs) + ($w31.cpuMs - $w30.cpuMs)) / (3 * [math]::Max(1, $wallMs)) * 1000, 1)

        $row = [pscustomobject]@{
            phase = $ph.name
            users = $ph.users
            matched = $res.matchedUsers
            hubRssMB = $h1.rssMB
            hubCpu01Pct = [math]::Round((($h1.cpuMs - $h0.cpuMs) / [math]::Max(1, $wallMs)) * 1000, 1)
            avgWorkerRssMB = $avgWRss
            avgWorkerCpu01Pct = $avgWCpu
            matchP50 = $res.matchMs.p50
            matchP95 = $res.matchMs.p95
            msgP50 = $res.msgMs.p50
            msgP95 = $res.msgMs.p95
            msgsPerSec = $res.msgsPerSec
            errorRatePct = $res.errorRatePct
        }
        $rows += $row
        Write-Host ("{0} ({1} VU): matched={2} | match={3}/{4}ms | msg={5}/{6}ms | rate={7}/s | Hub={8}MB/{9}% | AvgW={10}MB/{11}% | err={12}%" -f `
            $ph.name, $row.users, $row.matched, $row.matchP50, $row.matchP95, $row.msgP50, $row.msgP95, $row.msgsPerSec, `
            $row.hubRssMB, $row.hubCpu01Pct, $row.avgWorkerRssMB, $row.avgWorkerCpu01Pct, $row.errorRatePct)

        if ($row.errorRatePct -gt 2 -or $row.msgP95 -gt 1500) {
            Write-Host "STOPPING: breaking point reached at $($ph.users) VU (err=$($row.errorRatePct)%, msgP95=$($row.msgP95)ms)"
            break
        }
    }

    $summaryPath = Join-Path $outDir 'limit_benchmark.json'
    $rows | ConvertTo-Json -Depth 6 | Set-Content -Path $summaryPath -Encoding UTF8
    Write-Host "`nSaved $summaryPath"
}
finally {
    foreach ($p in @($hub, $w1, $w2, $w3)) {
        if ($p -and -not $p.HasExited) { $p.Kill() }
    }
}
