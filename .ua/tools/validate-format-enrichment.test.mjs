import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { stableJson } from "./format-contract.mjs";
import {
  assertBasePreserved,
  calculateProvidenceOverlap,
  canonicalizeGraph,
  restoreFileFromSnapshot,
  validateBaselineCounts,
  validateGraphTopology,
  validateNoDuplicateFileLayers,
  validatePrivacy,
} from "./validate-format-enrichment.mjs";

function graph() {
  return {
    version: "1.0.0",
    project: { name: "fixture", languages: [], frameworks: [], description: "fixture", analyzedAt: "2026-01-01T00:00:00.000Z", gitCommitHash: "0".repeat(40) },
    nodes: [
      { id: "file:a", type: "file", name: "a", filePath: "a" },
      { id: "concept:realmz-test", type: "concept", name: "test", tags: ["realmz-format"], complexity: "moderate" },
    ],
    edges: [{ source: "concept:realmz-test", target: "file:a", type: "contains", weight: 1 }],
    layers: [{ id: "layer:a", name: "A", nodeIds: ["file:a"] }],
    tour: [{ order: 1, title: "Base", description: "base", nodeIds: ["file:a"] }],
  };
}

test("canonical graph output and hashes are deterministic", () => {
  const first = graph();
  first.nodes.reverse();
  first.layers[0].nodeIds = ["file:a", "file:a"];
  const a = canonicalizeGraph(first);
  const b = canonicalizeGraph(structuredClone(first));
  assert.equal(stableJson(a), stableJson(b));
  assert.deepEqual(a.layers[0].nodeIds, ["file:a"]);
});

test("privacy rejects payload fields, resource names, decoded text, and data URLs", () => {
  for (const unsafe of [
    { payload: "AA" }, { resourceName: "secret" }, { decodedText: "secret" }, { link: "data:image/png;base64,AA" },
  ]) assert.throws(() => validatePrivacy(unsafe, { inventory: true }), /Privacy-unsafe/);
  assert.equal(validatePrivacy({ resourceType: "snd ", id: 1, sha256: "a".repeat(64) }, { inventory: true }), true);
});

test("topology rejects duplicate IDs, dangling edges, unsupported types, and orphans", () => {
  const duplicate = graph(); duplicate.nodes.push({ ...duplicate.nodes[0] });
  assert.throws(() => validateGraphTopology(duplicate), /Duplicate node/);
  const dangling = graph(); dangling.edges[0].target = "file:missing";
  assert.throws(() => validateGraphTopology(dangling), /Dangling edge/);
  const unsupported = graph(); unsupported.nodes[1].type = "mystery";
  assert.throws(() => validateGraphTopology(unsupported), /Unsupported node type/);
  const orphan = graph(); orphan.edges = [];
  assert.throws(() => validateGraphTopology(orphan), /Orphan enrichment node/);
  const missingComplexity = graph(); delete missingComplexity.nodes[1].complexity;
  assert.throws(() => validateGraphTopology(missingComplexity), /missing complexity/);
});

test("duplicate file layer membership is rejected", () => {
  const value = graph();
  value.layers.push({ id: "layer:b", name: "B", nodeIds: ["file:a"] });
  assert.throws(() => validateNoDuplicateFileLayers(value), /multiple layers/);
});

test("base preservation accepts additions and rejects removals", () => {
  const base = graph();
  const merged = structuredClone(base);
  merged.nodes.push({ id: "module:realmz-format:resource-fork", type: "module", name: "parser" });
  merged.edges.push({ source: "module:realmz-format:resource-fork", target: "file:a", type: "validates" });
  assert.equal(assertBasePreserved(base, merged), true);
  merged.nodes = merged.nodes.filter((node) => node.id !== "file:a");
  assert.throws(() => assertBasePreserved(base, merged), /Base node was not preserved/);
});

test("baseline count diagnostics identify the mismatched field", () => {
  const summary = {
    scannedFiles: 888, appleSingleFiles: 0, appleDoubleFiles: 0, rawResourceForks: 51,
    resourceEntries: 6341, resourceTypes: 61, semanticScenarioFiles: 464,
    scenarioSupportFiles: 16, nameMatchedCandidates: 7,
  };
  assert.equal(validateBaselineCounts({ summary }), true);
  assert.throws(() => validateBaselineCounts({ summary: { ...summary, resourceEntries: 1 } }), /resourceEntries/);
});

test("Providence overlap selects the matching base Realmz source corpus", () => {
  const inventory = { files: [{ path: "base/Realmz/Scenarios/A/Scenario.rsrc", resourceFork: { valid: true, entryCount: 3 } }] };
  const providence = { forks: [
    { scenario: "A", relativePath: "Scenario.rsrc", sourceRoot: "F:/Realmz/base/Realmz/Scenarios", resourceCount: 3 },
    { scenario: "A", relativePath: "Scenario.rsrc", sourceRoot: "F:/Divinity CD/Scenarios", resourceCount: 9 },
  ] };
  assert.deepEqual(calculateProvidenceOverlap(inventory, providence), { forkFiles: 1, resourceEntries: 3 });
});

test("failed merge recovery restores a byte-identical snapshot", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "realmz-format-recovery-"));
  const snapshot = path.join(root, "baseline.json");
  const target = path.join(root, "knowledge-graph.json");
  fs.writeFileSync(snapshot, "{\"good\":true}\n", "utf8");
  fs.writeFileSync(target, "{\"broken\":true}\n", "utf8");
  restoreFileFromSnapshot(snapshot, target);
  assert.deepEqual(fs.readFileSync(target), fs.readFileSync(snapshot));
});
