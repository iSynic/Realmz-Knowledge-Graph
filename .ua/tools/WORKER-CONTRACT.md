# Realmz format enrichment worker contract

This file is owned by the Sol integration agent. Workers must not edit it.

## Rust bridge

Command:

```text
cargo run --quiet --manifest-path <bridge>/Cargo.toml -- --input <input.json>
```

The input contains `projectRoot`, `providenceRoot`, and the normalized scanned
file list. The bridge writes one deterministic JSON document to stdout and no
files. It may read only paths beneath `projectRoot` and Providence parser source.

The output contains parser provenance plus per-file resource-fork/native parse
metadata. It must omit payload bytes, decoded text, resource names, data URLs,
and semantic record values. Resource entries are limited to four-byte type,
signed ID, length, SHA-256, preview status, and non-content diagnostics.

## Inventory generator

```text
node generate-format-inventory.mjs --project-root <root> --providence-root <root> --output <json>
```

It reads `.ua/intermediate/scan-result.json`, invokes the Rust bridge, emits one
inventory record per scanned file, and uses `format-contract.mjs` for stable JSON.

## Graph builder

```text
node build-format-graph.mjs --project-root <root> --inventory <json> --output <json>
```

It targets existing graph file-node IDs, emits only supported node/edge types,
adds no layers, and adds exactly one `Legacy Data Formats` tour step.

## Validator

```text
node validate-format-enrichment.mjs --project-root <root> --providence-root <root> --phase premerge|postmerge
```

Premerge validates inventory/subgraph and the locked corpus counts. Postmerge
also validates preservation, connectivity, metadata, privacy, and writes the
lock/report. Any issue exits non-zero.
