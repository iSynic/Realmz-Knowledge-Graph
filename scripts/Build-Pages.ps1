[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$PluginRoot,

    [string]$PagesBasePath = "/Realmz-Knowledge-Graph/"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$dashboardRoot = Join-Path ([System.IO.Path]::GetFullPath($PluginRoot)) "packages\dashboard"
$graphPath = Join-Path $repositoryRoot ".ua\knowledge-graph.json"
$siteRoot = Join-Path $repositoryRoot "site"
$dashboardDist = Join-Path $dashboardRoot "dist"

if (-not (Test-Path -LiteralPath $graphPath -PathType Leaf)) {
    throw "Knowledge graph not found: $graphPath"
}
if (-not (Test-Path -LiteralPath (Join-Path $dashboardRoot "vite.config.demo.ts") -PathType Leaf)) {
    throw "Understand Anything dashboard not found under: $PluginRoot"
}
if (-not $PagesBasePath.StartsWith("/") -or -not $PagesBasePath.EndsWith("/")) {
    throw "PagesBasePath must start and end with '/'."
}

Push-Location $PluginRoot
try {
    & pnpm --filter "@understand-anything/core" build
    if ($LASTEXITCODE -ne 0) { throw "Understand Anything core build failed." }

    & pnpm --filter "@understand-anything/dashboard" exec tsc -b
    if ($LASTEXITCODE -ne 0) { throw "Dashboard TypeScript build failed." }

    & pnpm --filter "@understand-anything/dashboard" exec vite build `
        --config vite.config.demo.ts `
        --base $PagesBasePath
    if ($LASTEXITCODE -ne 0) { throw "Dashboard static build failed." }
}
finally {
    Pop-Location
}

$expectedSiteRoot = [System.IO.Path]::GetFullPath((Join-Path $repositoryRoot "site"))
if ([System.IO.Path]::GetFullPath($siteRoot) -ne $expectedSiteRoot) {
    throw "Refusing to replace an unexpected site directory: $siteRoot"
}

if (Test-Path -LiteralPath $siteRoot) {
    Remove-Item -LiteralPath $siteRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $siteRoot | Out-Null
Get-ChildItem -LiteralPath $dashboardDist -Force |
    Copy-Item -Destination $siteRoot -Recurse -Force
Copy-Item -LiteralPath $graphPath -Destination (Join-Path $siteRoot "knowledge-graph.json") -Force
New-Item -ItemType File -Path (Join-Path $siteRoot ".nojekyll") -Force | Out-Null

# Vite can preserve mixed Windows line endings from the source template. Normalize
# the generated HTML so repository checks remain deterministic across platforms.
$indexPath = Join-Path $siteRoot "index.html"
$indexText = [System.IO.File]::ReadAllText($indexPath)
$indexText = $indexText.Replace("`r`n", "`n").Replace("`r", "`n")
[System.IO.File]::WriteAllText(
    $indexPath,
    $indexText,
    [System.Text.UTF8Encoding]::new($false)
)

$graphHash = (Get-FileHash -LiteralPath $graphPath -Algorithm SHA256).Hash.ToLowerInvariant()
$siteGraphHash = (Get-FileHash -LiteralPath (Join-Path $siteRoot "knowledge-graph.json") -Algorithm SHA256).Hash.ToLowerInvariant()
if ($graphHash -ne $siteGraphHash) {
    throw "Published graph does not match .ua/knowledge-graph.json."
}

Write-Host "Static dashboard built at $siteRoot"
Write-Host "Knowledge graph SHA-256: $graphHash"
