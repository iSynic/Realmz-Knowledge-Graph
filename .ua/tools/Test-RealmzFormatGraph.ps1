[CmdletBinding()]
param(
    [string]$ProjectRoot = "F:\Realmz Knowledge Graph"
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
$ToolsRoot = Join-Path $ProjectRoot ".ua\tools"
$BridgeManifest = Join-Path $ToolsRoot "providence-bridge\Cargo.toml"

if (Test-Path -LiteralPath $BridgeManifest) {
    cargo test --manifest-path $BridgeManifest
    if ($LASTEXITCODE -ne 0) { throw "Rust bridge tests failed." }
}

$NodeTests = @(Get-ChildItem -LiteralPath $ToolsRoot -Filter "*.test.mjs" -File | Sort-Object Name | ForEach-Object FullName)
if ($NodeTests.Count -gt 0) {
    node --test @NodeTests
    if ($LASTEXITCODE -ne 0) { throw "Node enrichment tests failed." }
}

Write-Host "Realmz format enrichment tests passed."
