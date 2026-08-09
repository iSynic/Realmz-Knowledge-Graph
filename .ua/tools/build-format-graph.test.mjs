import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_EDGE_TYPES,
  ALLOWED_NODE_TYPES,
  stableJson,
} from "./format-contract.mjs";
import {
  MAX_EDGES,
  MAX_NODES,
  buildFormatGraph,
} from "./build-format-graph.mjs";

function baseGraph(paths) {
  return {
    version: "1.0.0",
    project: { name: "fixture", languages: [], frameworks: [], description: "fixture", analyzedAt: "2026-01-01T00:00:00.000Z", gitCommitHash: "0".repeat(40) },
    nodes: paths.map((filePath) => ({ id: `file:${filePath}`, type: "file", name: filePath.split("/").at(-1), filePath })),
    edges: [],
    layers: [],
    tour: [],
  };
}

function inventory(files) {
  return { schemaVersion: 1, generatorVersion: "test", generatedAt: "2026-01-01T00:00:00.000Z", source: {}, summary: {}, files };
}

function fileRecord(path, overrides = {}) {
  return {
    path,
    sizeBytes: 12,
    sha256: "a".repeat(64),
    classification: "unsupported",
    confidence: "unsupported",
    parserStatus: "unsupported",
    wrapper: null,
    resourceFork: null,
    native: null,
    diagnostics: [],
    ...overrides,
  };
}

test("uses four-byte hex IDs for resource types including snd-space", () => {
  const filePath = "base/Realmz/Scenarios/Alpha/Scenario.rsrc";
  const graph = buildFormatGraph({
    projectRoot: process.cwd(),
    baseGraph: baseGraph([filePath]),
    inventory: inventory([fileRecord(filePath, {
      classification: "verified-raw-resource-fork",
      confidence: "verified",
      resourceFork: {
        valid: true,
        entries: [{ type: "snd ", id: 7, length: 4, notable: true }],
      },
    })]),
  });
  assert.ok(graph.nodes.some((node) => node.id === "concept:realmz-resource-type:736e6420"));
  assert.ok(graph.nodes.some((node) => node.id === "concept:realmz-resource-entry:736e6420:p7" && node.type === "concept"));
  assert.ok(graph.nodes.every((node) => node.complexity === "moderate"));
  assert.ok(graph.edges.some((edge) => edge.source === `file:${filePath}` && edge.target === "concept:realmz-resource-type:736e6420"));
});

test("groups scenario files under one stable scenario concept", () => {
  const paths = [
    "base/Realmz/Scenarios/Alpha/Scenario",
    "base/Realmz/Scenarios/Alpha/Data MD",
    "base/Realmz/Scenarios/Beta/Scenario",
  ];
  const graph = buildFormatGraph({
    projectRoot: process.cwd(),
    baseGraph: baseGraph(paths),
    inventory: inventory(paths.map((path) => fileRecord(path, {
      classification: "semantic-scenario-file",
      confidence: "semantic",
      native: { family: "land", status: "parsed" },
    }))),
  });
  const alpha = graph.nodes.find((node) => node.name === "Realmz Scenario: Alpha");
  assert.ok(alpha);
  assert.equal(alpha.complexity, "moderate");
  const alphaFiles = graph.edges.filter((edge) => edge.source === alpha.id && edge.type === "contains").map((edge) => edge.target);
  assert.deepEqual(alphaFiles, paths.slice(0, 2).map((path) => `file:${path}`).sort());
  assert.equal(graph.tour.filter((step) => step.title === "Legacy Data Formats").length, 1);
});

test("connects a validated empty resource fork to the parser module", () => {
  const filePath = "resources/Empty.rsrc";
  const graph = buildFormatGraph({
    projectRoot: process.cwd(),
    baseGraph: baseGraph([filePath]),
    inventory: inventory([fileRecord(filePath, {
      classification: "verified-raw-resource-fork",
      confidence: "verified",
      resourceFork: { valid: true, entries: [], entryCount: 0 },
    })]),
  });
  assert.ok(graph.edges.some((edge) =>
    edge.source === "module:realmz-format:resource-fork" &&
    edge.target === `file:${filePath}` &&
    edge.type === "validates"));
});

test("output is deterministic and uses only allowed types", () => {
  const path = "base/Realmz/Scenarios/Alpha/Data MD";
  const input = inventory([fileRecord(path, {
    classification: "semantic-scenario-file",
    confidence: "semantic",
    native: { family: "land", status: "ok" },
  })]);
  const base = baseGraph([path]);
  const first = buildFormatGraph({ projectRoot: process.cwd(), baseGraph: base, inventory: input });
  const second = buildFormatGraph({ projectRoot: process.cwd(), baseGraph: base, inventory: input });
  assert.equal(stableJson(first), stableJson(second));
  assert.ok(first.nodes.every((node) => ALLOWED_NODE_TYPES.has(node.type)));
  assert.ok(first.edges.every((edge) => ALLOWED_EDGE_TYPES.has(edge.type)));
  assert.deepEqual(first.layers, []);
  assert.equal(first.tour.length, 1);
});

test("enforces node and edge caps deterministically", () => {
  const paths = [];
  const files = [];
  for (let index = 0; index < 1200; index += 1) {
    const type = String.fromCharCode(0x41 + (index >> 8), 0x20 + ((index >> 4) & 0x5f), 0x30 + ((index >> 2) & 0x5f), 0x41 + (index & 0x1f));
    const path = `base/Realmz/Scenarios/Cap/Data ${index}`;
    paths.push(path);
    files.push(fileRecord(path, {
      classification: "verified-raw-resource-fork",
      confidence: "verified",
      resourceFork: { valid: true, entries: [{ type, id: index, length: 1, notable: true }] },
    }));
  }
  const graph = buildFormatGraph({ projectRoot: process.cwd(), baseGraph: baseGraph(paths), inventory: inventory(files) });
  assert.ok(graph.nodes.length <= MAX_NODES);
  assert.ok(graph.edges.length <= MAX_EDGES);
  assert.equal(graph.nodes.filter((node) => node.type === "module").length, 3);
  assert.ok(graph.nodes.every((node) => graph.nodes.some((other) => other.id === node.id)));
});

test("does not copy payload, decoded text, resource names, or URLs", () => {
  const path = "base/Realmz/Scenarios/Privacy/Scenario.rsrc";
  const secret = "DO-NOT-COPY-THIS-PAYLOAD";
  const graph = buildFormatGraph({
    projectRoot: process.cwd(),
    baseGraph: baseGraph([path]),
    inventory: inventory([fileRecord(path, {
      classification: "verified-raw-resource-fork",
      confidence: "verified",
      resourceFork: {
        valid: true,
        entries: [{ type: "TEXT", id: 1, length: 5, notable: true, resourceName: secret, payload: secret, decodedText: secret, dataUrl: `data:text/plain,${secret}` }],
      },
    })]),
  });
  const output = JSON.stringify(graph);
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes("data:text/plain"), false);
});
