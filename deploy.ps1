param(
    [string]$Message = ""
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

Write-Host "1/3 Verifying Rust release build (cargo check --release)..." -ForegroundColor Cyan
cargo check --release
if ($LASTEXITCODE -ne 0) {
    throw "cargo check --release failed — aborting deploy."
}

Write-Host "`n2/3 Checking Git status & pushing to origin main..." -ForegroundColor Cyan
if (-not (Test-Path ".git")) {
    Write-Host "No .git repository found yet. Initialize with: git init; git remote add origin <repo-url>" -ForegroundColor Yellow
} else {
    git add -A
    $changes = git status --porcelain
    if ($changes) {
        if (-not $Message) {
            $Message = "deploy: update $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
        }
        git commit -m $Message
        git push origin main
    } else {
        Write-Host "No new changes to commit." -ForegroundColor DarkGray
    }
}

Write-Host "`n3/3 Deploying web/ to Cloudflare Pages..." -ForegroundColor Cyan
if (Get-Command npx -ErrorAction SilentlyContinue) {
    npx wrangler pages deploy web --project-name=kotha
} else {
    Write-Host "npx not found — push to GitHub to trigger Cloudflare Pages auto-deploy." -ForegroundColor Yellow
}

Write-Host "`nDeploy workflow finished!" -ForegroundColor Green
