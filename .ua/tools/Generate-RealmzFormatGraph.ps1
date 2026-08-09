[CmdletBinding()]
param(
    [string]$ProjectRoot = "F:\Realmz Knowledge Graph",
    [string]$ProvidenceRoot = "F:\Realmz - Providence"
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
$ProvidenceRoot = (Resolve-Path -LiteralPath $ProvidenceRoot).Path
$UaRoot = Join-Path $ProjectRoot ".ua"
$ToolsRoot = Join-Path $UaRoot "tools"
$InventoryPath = Join-Path $UaRoot "realmz-format-inventory.json"
$SubgraphPath = Join-Path $UaRoot "realmz-format-knowledge-graph.json"
$GraphPath = Join-Path $UaRoot "knowledge-graph.json"
$MetaPath = Join-Path $UaRoot "meta.json"
$BaselinePath = Join-Path $UaRoot "baseline\source-knowledge-graph.json"
$TemporaryRoot = Join-Path $UaRoot "tmp\format-enrichment"
$PreMergePath = Join-Path $TemporaryRoot "pre-merge-knowledge-graph.json"
$MergeScript = "C:\Users\Eric\.understand-anything\repo\understand-anything-plugin\skills\understand\merge-subdomain-graphs.py"

function Invoke-Checked {
    param([string]$Label, [scriptblock]$Command)
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Label failed with exit code $LASTEXITCODE" }
}

if (-not (Test-Path -LiteralPath $GraphPath) -or -not (Test-Path -LiteralPath $MetaPath)) {
    throw "The base Understand Anything graph or metadata is missing."
}

$RealmzHead = (git -C $ProjectRoot rev-parse HEAD).Trim()
$Meta = Get-Content -LiteralPath $MetaPath -Raw | ConvertFrom-Json
if ($Meta.gitCommitHash -ne $RealmzHead) {
    throw "The base graph is stale: meta=$($Meta.gitCommitHash), HEAD=$RealmzHead"
}

$RealmzTracked = @(git -C $ProjectRoot status --porcelain --untracked-files=no)
if ($RealmzTracked.Count -gt 0) { throw "Tracked Realmz changes are present outside the local .ua artifact scope." }

$ProvidenceRelevant = @(git -C $ProvidenceRoot status --porcelain --untracked-files=no -- src-tauri/src/resource_fork.rs src-tauri/src/resource_preview src-tauri/src/realmz src-tauri/src/lib.rs src-tauri/Cargo.toml)
if ($ProvidenceRelevant.Count -gt 0) { throw "Tracked Providence parser changes are present." }

New-Item -ItemType Directory -Force -Path $TemporaryRoot, (Split-Path -Parent $BaselinePath) | Out-Null

Invoke-Checked "Inventory generation" {
    node (Join-Path $ToolsRoot "generate-format-inventory.mjs") --project-root $ProjectRoot --providence-root $ProvidenceRoot --output $InventoryPath
}
Invoke-Checked "Subgraph generation" {
    node (Join-Path $ToolsRoot "build-format-graph.mjs") --project-root $ProjectRoot --inventory $InventoryPath --output $SubgraphPath
}
Invoke-Checked "Pre-merge validation" {
    node (Join-Path $ToolsRoot "validate-format-enrichment.mjs") --project-root $ProjectRoot --providence-root $ProvidenceRoot --phase premerge
}

if (-not (Test-Path -LiteralPath $BaselinePath)) {
    Copy-Item -LiteralPath $GraphPath -Destination $BaselinePath
}
Copy-Item -LiteralPath $GraphPath -Destination $PreMergePath -Force

try {
    Invoke-Checked "Subdomain merge" {
        python $MergeScript $ProjectRoot $SubgraphPath
    }
    Invoke-Checked "Post-merge validation" {
        node (Join-Path $ToolsRoot "validate-format-enrichment.mjs") --project-root $ProjectRoot --providence-root $ProvidenceRoot --phase postmerge --canonicalize
    }
}
catch {
    Copy-Item -LiteralPath $PreMergePath -Destination $GraphPath -Force
    throw
}

Write-Host "Realmz format enrichment completed: $GraphPath"
