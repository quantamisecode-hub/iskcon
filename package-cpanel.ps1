# =============================================================
# Package production build for Namecheap cPanel
# =============================================================

Write-Host "1. Building Backend and Frontend..." -ForegroundColor Cyan
if (Test-Path "$PSScriptRoot\backend\dist") {
    Remove-Item -Recurse -Force "$PSScriptRoot\backend\dist"
}
npm run build
if ($LASTEXITCODE -ne 0) {
    throw "Build failed with exit code $LASTEXITCODE"
}

$deployDir = Join-Path $PSScriptRoot "cpanel-deploy"
$zipPath = Join-Path $PSScriptRoot "cpanel-deploy.zip"

if (Test-Path $deployDir) {
    Remove-Item -Recurse -Force $deployDir
}
if (Test-Path $zipPath) {
    Remove-Item -Force $zipPath
}

Write-Host "2. Creating staging directory: $deployDir" -ForegroundColor Cyan
New-Item -ItemType Directory -Path $deployDir | Out-Null
New-Item -ItemType Directory -Path "$deployDir\public" | Out-Null
New-Item -ItemType Directory -Path "$deployDir\node_modules" | Out-Null

Write-Host "3. Copying compiled backend..." -ForegroundColor Cyan
Copy-Item -Recurse "backend\dist" "$deployDir\dist"
Copy-Item -Recurse "backend\prisma" "$deployDir\prisma"
Copy-Item "backend\app.js" "$deployDir\"

Write-Host "3b. Bundling pre-generated Prisma client with Linux binaries..." -ForegroundColor Cyan
Copy-Item -Recurse "backend\node_modules\@prisma" "$deployDir\node_modules\@prisma"
Copy-Item -Recurse "backend\node_modules\.prisma" "$deployDir\node_modules\.prisma"

# Remove Windows binaries & temp files from the cPanel bundle to reduce zip size
Get-ChildItem -Path "$deployDir\node_modules\.prisma\client\query_engine-windows*" -ErrorAction SilentlyContinue | Remove-Item -Force

Write-Host "4. Generating clean production package.json (no devDependencies, no Windows lockfile)..." -ForegroundColor Cyan
$pkgJson = @'
{
  "name": "food-inventory-backend",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "app.js",
  "scripts": {
    "start": "node app.js"
  },
  "dependencies": {
    "@node-rs/argon2": "^2.2.2",
    "@prisma/client": "^6.16.0",
    "cookie-parser": "^1.4.7",
    "cors": "^2.8.5",
    "dotenv": "^17.2.0",
    "express": "^5.1.0",
    "express-rate-limit": "^8.1.0",
    "helmet": "^8.1.0",
    "pino": "^9.10.0",
    "socket.io": "^4.8.4",
    "zod": "^4.1.0"
  }
}
'@
[System.IO.File]::WriteAllText("$deployDir\package.json", $pkgJson, [System.Text.UTF8Encoding]::new($false))

Write-Host "5. Copying built frontend into public directory..." -ForegroundColor Cyan
Copy-Item -Recurse "frontend\dist\*" "$deployDir\public\"

Write-Host "6. Creating production .env template..." -ForegroundColor Cyan
Copy-Item "cpanel_update_diff.sql" "$deployDir\cpanel_update_diff.sql" -Force
@'
NODE_ENV=production
PORT=5000

# MySQL (local on the cPanel server)
DATABASE_URL="mysql://quanusse_iskon:4zMbeG!s[_YVTyR$@localhost:3306/quanusse_iskon"

# Allowed browser origin (your production domain with https://)
CORS_ORIGIN=https://YOUR_DOMAIN.COM

# Security & Cookies
COOKIE_SECURE=true
COOKIE_SAME_SITE=lax
SESSION_COOKIE_NAME=fis_session
SESSION_EXPIRES_DAYS=7

# Body & Rate limits
REQUEST_BODY_LIMIT=100kb
RATE_LIMIT_WINDOW_MS=900000
RATE_LIMIT_MAX=300
AUTH_RATE_LIMIT_MAX=10

LOG_LEVEL=info
'@ | Out-File -FilePath "$deployDir\.env.example" -Encoding utf8

Write-Host "7. Compressing to $zipPath (with Unix '/' paths for Linux cPanel)..." -ForegroundColor Cyan
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipStream = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::Create)
try {
    $archive = New-Object System.IO.Compression.ZipArchive($zipStream, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        $baseLen = $deployDir.TrimEnd('\', '/').Length + 1
        Get-ChildItem -Path $deployDir -Recurse -File -Force | ForEach-Object {
            $rel = $_.FullName.Substring($baseLen).Replace('\', '/')
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $archive,
                $_.FullName,
                $rel,
                [System.IO.Compression.CompressionLevel]::Optimal
            ) | Out-Null
        }
    } finally {
        $archive.Dispose()
    }
} finally {
    $zipStream.Dispose()
}
Copy-Item $zipPath (Join-Path $PSScriptRoot "cpanel_deploy.zip") -Force

Write-Host "`nReady! Upload cpanel-deploy.zip or cpanel_deploy.zip to cPanel." -ForegroundColor Green
