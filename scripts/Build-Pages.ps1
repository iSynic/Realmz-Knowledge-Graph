[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$PluginRoot,

    [Parameter(Mandatory = $true)]
    [string]$RealmzRoot,

    [string]$PagesBasePath = "/Realmz-Knowledge-Graph/"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$dashboardRoot = Join-Path ([System.IO.Path]::GetFullPath($PluginRoot)) "packages\dashboard"
$graphPath = Join-Path $repositoryRoot ".ua\knowledge-graph.json"
$siteRoot = Join-Path $repositoryRoot "site"
$dashboardDist = Join-Path $dashboardRoot "dist"
$sourceSnapshotBuilder = Join-Path $repositoryRoot "scripts\build-source-snapshot.mjs"
$sourceAdapter = Join-Path $repositoryRoot "scripts\static-source-adapter.js"
$buildLockPath = Join-Path $repositoryRoot "site-build.lock.json"

if (-not (Test-Path -LiteralPath $graphPath -PathType Leaf)) {
    throw "Knowledge graph not found: $graphPath"
}
if (-not (Test-Path -LiteralPath (Join-Path $dashboardRoot "vite.config.demo.ts") -PathType Leaf)) {
    throw "Understand Anything dashboard not found under: $PluginRoot"
}
if (-not (Test-Path -LiteralPath (Join-Path ([System.IO.Path]::GetFullPath($RealmzRoot)) ".git") -PathType Container)) {
    throw "Realmz checkout not found: $RealmzRoot"
}
if (-not $PagesBasePath.StartsWith("/") -or -not $PagesBasePath.EndsWith("/")) {
    throw "PagesBasePath must start and end with '/'."
}

$graph = Get-Content -LiteralPath $graphPath -Raw | ConvertFrom-Json
$realmzCommit = $graph.project.gitCommitHash
$realmzHead = (& git -C $RealmzRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $realmzHead -ne $realmzCommit) {
    throw "Realmz HEAD must match graph commit $realmzCommit (found $realmzHead)."
}

$sourceSnapshotTemp = Join-Path ([System.IO.Path]::GetTempPath()) ("realmz-source-snapshot-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $sourceSnapshotTemp | Out-Null
try {
    $snapshotSummaryJson = & node $sourceSnapshotBuilder `
        --graph $graphPath `
        --realmz-root $RealmzRoot `
        --output $sourceSnapshotTemp
    if ($LASTEXITCODE -ne 0) { throw "Realmz source snapshot generation failed." }
    $snapshotSummary = $snapshotSummaryJson | ConvertFrom-Json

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
    Copy-Item -LiteralPath (Join-Path $sourceSnapshotTemp "source") -Destination $siteRoot -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $sourceSnapshotTemp "source-manifest.json") -Destination $siteRoot -Force
    Copy-Item -LiteralPath $sourceAdapter -Destination (Join-Path $siteRoot "static-source-adapter.js") -Force
    New-Item -ItemType File -Path (Join-Path $siteRoot ".nojekyll") -Force | Out-Null

    $demoSentinel = "__demo__"
    $staticSentinel = "__static__"
    $indexPath = Join-Path $siteRoot "index.html"
    $indexText = [System.IO.File]::ReadAllText($indexPath)
    $entryMatch = [regex]::Match($indexText, 'src="[^\"]*/assets/([^\"]+\.js)"')
    if (-not $entryMatch.Success) {
        throw "Could not identify the dashboard entry bundle in generated index.html."
    }
    $entryBundlePath = Join-Path (Join-Path $siteRoot "assets") $entryMatch.Groups[1].Value
    $entryBundleText = [System.IO.File]::ReadAllText($entryBundlePath)
    $sentinelCount = ([regex]::Matches($entryBundleText, [regex]::Escape($demoSentinel))).Count
    if ($sentinelCount -ne 2) {
        throw "Expected exactly two access-token sentinels in the dashboard entry bundle, found $sentinelCount."
    }
    $entryBundleText = $entryBundleText.Replace($demoSentinel, $staticSentinel)
    [System.IO.File]::WriteAllText($entryBundlePath, $entryBundleText, [System.Text.UTF8Encoding]::new($false))
    $entryBundleHash = (Get-FileHash -LiteralPath $entryBundlePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $staticSourceAssetVersion = $entryBundleHash.Substring(0, 12)

    # Lazy dashboard chunks import the entry bundle, so renaming only the entry
    # breaks that cycle. Version every relative JavaScript import with one stable
    # query instead; this keeps module identities coherent while bypassing stale
    # browser and CDN cache entries after post-processing Vite output.
    $versionedJavaScriptReferences = 0
    $relativeJavaScriptPattern = '(?<quote>["''])(?<url>\./[^"''?]+\.js)\k<quote>'
    Get-ChildItem -LiteralPath (Join-Path $siteRoot "assets") -Filter "*.js" -File | ForEach-Object {
        $bundleText = [System.IO.File]::ReadAllText($_.FullName)
        $bundleText = [regex]::Replace($bundleText, $relativeJavaScriptPattern, {
            param($match)
            $script:versionedJavaScriptReferences += 1
            return $match.Groups['quote'].Value + $match.Groups['url'].Value + '?v=' + $staticSourceAssetVersion + $match.Groups['quote'].Value
        })
        [System.IO.File]::WriteAllText($_.FullName, $bundleText, [System.Text.UTF8Encoding]::new($false))
    }
    if ($versionedJavaScriptReferences -lt 1) {
        throw "No JavaScript module references were versioned."
    }

    $remainingDemoSentinels = 0
    Get-ChildItem -LiteralPath (Join-Path $siteRoot "assets") -Filter "*.js" -File | ForEach-Object {
        $bundleText = [System.IO.File]::ReadAllText($_.FullName)
        $remainingDemoSentinels += ([regex]::Matches($bundleText, [regex]::Escape($demoSentinel))).Count
    }
    if ($remainingDemoSentinels -ne 1) {
        throw "Expected the CodeViewer demo guard to remain unchanged, found $remainingDemoSentinels remaining sentinels."
    }

    # Vite can preserve mixed Windows line endings from the source template. Normalize
    # the generated HTML so repository checks remain deterministic across platforms.
    $moduleMarker = '    <script type="module"'
    $adapterTag = '    <script src="' + $PagesBasePath + 'static-source-adapter.js"></script>' + "`n"
    if (-not $indexText.Contains($moduleMarker)) {
        throw "Could not find the dashboard module script in generated index.html."
    }
    $indexText = $indexText.Replace($moduleMarker, $adapterTag + $moduleMarker)
    $htmlJavaScriptReferencePattern = '(src|href)="([^"]+\.js)"'
    $htmlJavaScriptReplacement = '$1="$2?v=' + $staticSourceAssetVersion + '"'
    $indexText = [regex]::Replace($indexText, $htmlJavaScriptReferencePattern, $htmlJavaScriptReplacement)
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

    $existingLock = Get-Content -LiteralPath $buildLockPath -Raw | ConvertFrom-Json
    $lock = [ordered]@{
        schemaVersion = 2
        realmzCommit = $realmzCommit
        understandAnythingVersion = $existingLock.understandAnythingVersion
        understandAnythingCommit = $existingLock.understandAnythingCommit
        pagesBasePath = $PagesBasePath
        knowledgeGraphSha256 = $graphHash
        sourceManifestSha256 = $snapshotSummary.manifestSha256
        sourceFileCount = $snapshotSummary.fileCount
        sourceBytes = $snapshotSummary.totalSizeBytes
        staticSourceSentinelReplacements = $sentinelCount
        staticSourceAssetVersion = $staticSourceAssetVersion
        versionedJavaScriptReferences = $versionedJavaScriptReferences
    }
    $lockText = ($lock | ConvertTo-Json -Depth 3) + "`n"
    [System.IO.File]::WriteAllText($buildLockPath, $lockText.Replace("`r`n", "`n"), [System.Text.UTF8Encoding]::new($false))

    Write-Host "Static dashboard built at $siteRoot"
    Write-Host "Knowledge graph SHA-256: $graphHash"
    Write-Host "Source snapshot: $($snapshotSummary.fileCount) files, $($snapshotSummary.totalSizeBytes) bytes"
}
finally {
    $expectedTempParent = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
    $resolvedTemp = [System.IO.Path]::GetFullPath($sourceSnapshotTemp)
    if ($resolvedTemp.StartsWith($expectedTempParent) -and (Split-Path -Leaf $resolvedTemp).StartsWith("realmz-source-snapshot-")) {
        Remove-Item -LiteralPath $resolvedTemp -Recurse -Force -ErrorAction SilentlyContinue
    }
}
