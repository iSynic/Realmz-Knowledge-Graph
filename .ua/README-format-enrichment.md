# Realmz format enrichment

This local extension supplements the Realmz Understand Anything graph with
metadata-only knowledge from Providence's public resource-fork, preview, and
native Realmz parsers. It changes no Realmz source file and writes nothing to
the Providence checkout.

## Generate

From `F:\Realmz Knowledge Graph`:

```powershell
.\.ua\tools\Generate-RealmzFormatGraph.ps1 `
  -ProjectRoot "F:\Realmz Knowledge Graph" `
  -ProvidenceRoot "F:\Realmz - Providence"
```

The command requires the base graph and `.ua/meta.json` to identify Realmz
`HEAD`, rejects tracked Realmz changes and tracked Providence parser changes,
generates and validates the sidecars, saves the source graph, merges the
subdomain graph, canonicalizes the result, and writes the lock and report. A
pre-merge failure leaves the graph untouched. A merge or post-merge failure
restores the exact pre-merge graph snapshot.

Run all local tests with:

```powershell
.\.ua\tools\Test-RealmzFormatGraph.ps1
```

## Artifacts

- `realmz-format-inventory.json` contains one metadata-only classification per
  scanned file, hashes and sizes, resource type/ID/length/hash metadata, parser
  status, record geometry, diagnostics, and aggregate counts.
- `realmz-format-knowledge-graph.json` is the mergeable subdomain graph.
- `format-enrichment.lock.json` records both repository commits, generator
  versions, and hashes of the source graph, inventory, subgraph, and merged
  graph.
- `format-enrichment-report.json` records counts, graph deltas, diagnostics,
  skipped files, and validation checks.
- `baseline/source-knowledge-graph.json` is the recoverable graph before this
  enrichment was first merged.
- `tools/` contains the PowerShell orchestration, Node generators and validator,
  JSON schemas, tests, and the relative-path Rust bridge to Providence.

All generated material stays under `.ua`. The inventory deliberately excludes
resource payloads, raw bytes, decoded text, resource names, data URLs, and
semantic record field values. It stores no extracted picture, sound, or text
asset. SHA-256 values describe inputs and resource payload identity without
retaining the payloads.

## Locked corpus and provenance

The locked Realmz source commit is
`4089d550ab606172bac850ac055677c36c6ff547`. Acceptance requires 888 scanned
files, 0 AppleSingle wrappers, 0 AppleDouble wrappers, 51 valid bare resource
forks, 6,341 entries across 61 four-byte types, 464 semantic scenario files, 16
scenario support files, and 7 outside name-only candidates.

Providence provenance is recorded from its current `HEAD`. Its generated
`docs/generated/resource-fork-inventory.json` is checked independently against
the rows whose source root is `base/Realmz/Scenarios`; the overlap must be 28
forks and 3,303 entries. Other Providence corpus roots, including duplicate
Divinity CD scenarios, are intentionally not substituted for this source
checkout.

Compatibility race/caste files that Providence can parse but which are outside
the locked 464-file primary semantic set retain parser metadata and graph
relationships without being promoted to semantic scenario files. Files matched
only by basename outside a scenario directory remain name-only candidates.

## View the graph

After successful generation, launch the existing local viewer:

```powershell
.\.ua\viewer\start-viewer.ps1
```

Open the URL printed by the script and choose the **Legacy Data Formats** tour.
The tour connects scenario directories, native data families, four-byte
Macintosh resource types, notable source-backed resource IDs, parser modules,
and exact Realmz source consumers. No second layer is added; existing files
remain in the `game-data` layer.

## Regeneration limitations

Generation analyzes only files already present in this Realmz clone. It does
not import an external corpus, extract media, infer contents for malformed or
unsupported files, or modify either source repository. The lock is expected to
change when Realmz `HEAD`, Providence `HEAD`, the base graph, parser behavior,
or generator versions change. Regenerate the base Understand Anything graph
first when `.ua/meta.json` no longer matches Realmz `HEAD`.
