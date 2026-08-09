# Realmz Knowledge Graph

An interactive, source-backed knowledge graph for the classic Realmz codebase, including Providence-backed metadata about native Realmz data files and Macintosh resource forks.

## Browse the graph

The published dashboard is available at:

**https://isynic.github.io/Realmz-Knowledge-Graph/**

The static site supports graph navigation, search, architectural layers, guided tours, exports, and inline viewing of graph-referenced Realmz source files. The source viewer serves a textual snapshot read directly from the analyzed Realmz commit; live working-tree staleness checks remain a local-dashboard feature.

## Provenance

- Realmz source: [Realmz-Castle/realmz](https://github.com/Realmz-Castle/realmz)
- Analyzed Realmz commit: [`4089d550ab606172bac850ac055677c36c6ff547`](https://github.com/Realmz-Castle/realmz/commit/4089d550ab606172bac850ac055677c36c6ff547)
- Dashboard: [Understand Anything](https://github.com/Egonex-AI/Understand-Anything), version 2.9.4
- Dashboard source commit: [`fe8c5bc591716aafd79b4765549328f08ef5a52e`](https://github.com/Egonex-AI/Understand-Anything/commit/fe8c5bc591716aafd79b4765549328f08ef5a52e)

The canonical merged graph is [`.ua/knowledge-graph.json`](.ua/knowledge-graph.json). Format-enrichment provenance and validation results are recorded in [`.ua/format-enrichment.lock.json`](.ua/format-enrichment.lock.json) and [`.ua/format-enrichment-report.json`](.ua/format-enrichment-report.json).

## Repository layout

- `.ua/knowledge-graph.json` — merged Understand Anything graph.
- `.ua/realmz-format-inventory.json` — metadata-only file-format inventory.
- `.ua/realmz-format-knowledge-graph.json` — mergeable format subgraph.
- `.ua/tools/` — local enrichment generators, schemas, bridge source, and tests.
- `site/` — static dashboard deployed to GitHub Pages.
- `site/source-manifest.json` and `site/source/` — commit-locked textual source snapshot used by the inline viewer.
- `scripts/Build-Pages.ps1` — reproducible local static-site build.

No extracted images, audio, decoded text payloads, resource names, or raw resource bytes are stored in the enrichment inventory. The Rust `target/` directory is intentionally excluded because it is a reproducible compiler cache rather than part of the graph.

## Rebuilding the Pages bundle

The build script expects a local checkout of Understand Anything 2.9.4 with dependencies installed:

```powershell
.\scripts\Build-Pages.ps1 `
  -PluginRoot "C:\Users\Eric\.understand-anything\repo\understand-anything-plugin" `
  -RealmzRoot "F:\Realmz Knowledge Graph"
```

The build refuses a Realmz checkout whose `HEAD` does not match the commit recorded in the graph. It publishes only graph-referenced textual files under `src/`, selected project scripts, and top-level build/documentation files; game data, fonts, resource forks, vendored dependencies, generated `.ua` content, and binary files are excluded. GitHub Actions publishes the committed `site/` directory. It does not regenerate the graph or contact the Realmz and Providence repositories.

## Licensing

Realmz-derived graph content is distributed under the repository's CC BY-NC-SA 4.0 license. The embedded dashboard is derived from the MIT-licensed Understand Anything project; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
