import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_EDGE_TYPES,
  ALLOWED_NODE_TYPES,
  BASELINE,
  CONTRACT_VERSION,
  GENERATOR_VERSION,
  atomicWriteJson,
  normalizeRelativePath,
  sha256Bytes,
  sha256File,
  stableJson,
} from "./format-contract.mjs";

export const VALIDATOR_VERSION = "1.0.0";
const MAX_NODES = 1000;
const MAX_EDGES = 10000;
const MODULE_IDS = new Set([
  "module:realmz-format:resource-fork",
  "module:realmz-format:preview-codec",
  "module:realmz-format:native-record",
]);
const CLASSIFICATIONS = new Set([
  "verified-wrapper",
  "verified-raw-resource-fork",
  "semantic-scenario-file",
  "scenario-support-file",
  "name-matched-candidate",
  "unsupported",
  "malformed",
]);
const INVENTORY_FORBIDDEN_KEYS = new Set([
  "payload", "payloadbytes", "rawbytes", "bytes", "data", "dataurl",
  "base64", "decoded", "decodedtext", "text", "name", "resourcename",
  "recordvalues", "recordfields", "semanticvalue", "fieldvalues",
]);

function fail(message) {
  throw new Error(message);
}

function compareText(left, right) {
  return String(left).localeCompare(String(right), "en", { sensitivity: "variant" });
}

function edgeKey(edge) {
  return `${edge?.source ?? ""}\u0000${edge?.target ?? ""}\u0000${edge?.type ?? ""}`;
}

function readJson(filePath, label = path.basename(filePath)) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    fail(`Unable to read ${label}: ${error.message}`);
  }
}

function gitHead(root) {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0) fail(`Unable to read git HEAD for ${root}: ${(result.stderr || "").trim()}`);
  return result.stdout.trim();
}

function normalizedFilePath(node) {
  const value = node?.filePath ?? (String(node?.id ?? "").startsWith("file:") ? String(node.id).slice(5) : "");
  return normalizeRelativePath(String(value));
}

function baseFileIndex(baseGraph) {
  const output = new Map();
  for (const node of baseGraph?.nodes ?? []) {
    if (node?.type !== "file" || typeof node.id !== "string") continue;
    const filePath = normalizedFilePath(node);
    if (filePath) output.set(filePath, node.id);
  }
  return output;
}

function isEnrichmentNode(node) {
  return MODULE_IDS.has(node?.id) ||
    String(node?.id ?? "").startsWith("concept:realmz-") ||
    (Array.isArray(node?.tags) && node.tags.includes("realmz-format"));
}

export function canonicalizeGraph(graph) {
  const output = structuredClone(graph);
  output.nodes = [...(output.nodes ?? [])].sort((a, b) => compareText(a.id, b.id));
  output.edges = [...(output.edges ?? [])].sort((a, b) => compareText(edgeKey(a), edgeKey(b)));
  output.layers = [...(output.layers ?? [])]
    .map((layer) => ({ ...layer, nodeIds: [...new Set(layer.nodeIds ?? [])].sort(compareText) }))
    .sort((a, b) => compareText(a.id, b.id));
  output.tour = [...(output.tour ?? [])]
    .map((step) => ({ ...step, nodeIds: [...new Set(step.nodeIds ?? [])].sort(compareText) }))
    .sort((a, b) => (Number(a.order ?? 0) - Number(b.order ?? 0)) || compareText(a.title, b.title))
    .map((step, index) => ({ ...step, order: index + 1 }));
  return output;
}

export function validatePrivacy(value, { inventory = false } = {}) {
  const visit = (item, location) => {
    if (Array.isArray(item)) {
      item.forEach((entry, index) => visit(entry, `${location}[${index}]`));
      return;
    }
    if (!item || typeof item !== "object") {
      if (typeof item === "string" && /^data:/i.test(item)) fail(`Privacy-unsafe data URL at ${location}`);
      return;
    }
    for (const [key, child] of Object.entries(item)) {
      const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
      if (inventory && INVENTORY_FORBIDDEN_KEYS.has(normalized)) {
        fail(`Privacy-unsafe inventory field '${key}' at ${location}`);
      }
      visit(child, `${location}.${key}`);
    }
  };
  visit(value, "$ ".trim());
  return true;
}

export function validateInventoryStructure(inventory) {
  if (!inventory || typeof inventory !== "object") fail("Inventory must be an object");
  if (inventory.schemaVersion !== CONTRACT_VERSION) fail(`Inventory schemaVersion must be ${CONTRACT_VERSION}`);
  if (typeof inventory.generatorVersion !== "string" || !inventory.generatorVersion) fail("Inventory generatorVersion is missing");
  if (!inventory.source || typeof inventory.source !== "object") fail("Inventory source provenance is missing");
  if (!inventory.summary || typeof inventory.summary !== "object") fail("Inventory summary is missing");
  if (!Array.isArray(inventory.files)) fail("Inventory files must be an array");
  const paths = new Set();
  for (const [index, record] of inventory.files.entries()) {
    if (!record || typeof record !== "object") fail(`Inventory file ${index} is not an object`);
    const relative = normalizeRelativePath(String(record.path ?? ""));
    if (!relative || relative.startsWith("/") || /^[A-Za-z]:\//.test(relative) || relative.split("/").includes("..")) {
      fail(`Inventory path is outside the declared project root: ${record.path}`);
    }
    if (paths.has(relative)) fail(`Duplicate inventory path: ${relative}`);
    paths.add(relative);
    if (!Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 0) fail(`Invalid size for ${relative}`);
    if (!/^[0-9a-f]{64}$/.test(String(record.sha256 ?? ""))) fail(`Invalid SHA-256 for ${relative}`);
    if (!CLASSIFICATIONS.has(record.classification)) fail(`Unsupported classification '${record.classification}' for ${relative}`);
    for (const entry of record.resourceFork?.entries ?? []) {
      if (!/^[0-9a-f]{8}$/.test(String(entry.resourceTypeHex ?? ""))) fail(`Invalid four-byte resource type for ${relative}`);
      if (!Number.isInteger(entry.id) || entry.id < -32768 || entry.id > 32767) fail(`Invalid resource ID for ${relative}`);
      if (entry.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(entry.sha256))) fail(`Invalid resource hash for ${relative}`);
    }
  }
  validatePrivacy(inventory, { inventory: true });
  return true;
}

export function validateBaselineCounts(inventory) {
  for (const key of [
    "scannedFiles", "appleSingleFiles", "appleDoubleFiles", "rawResourceForks",
    "resourceEntries", "resourceTypes", "semanticScenarioFiles",
    "scenarioSupportFiles", "nameMatchedCandidates",
  ]) {
    if (inventory?.summary?.[key] !== BASELINE[key]) {
      fail(`Baseline count mismatch for ${key}: expected ${BASELINE[key]}, got ${inventory?.summary?.[key]}`);
    }
  }
  return true;
}

export function validateGraphTopology(graph, { baseGraph = null, subgraph = false } = {}) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !Array.isArray(graph.layers) || !Array.isArray(graph.tour)) {
    fail("Graph must contain nodes, edges, layers, and tour arrays");
  }
  if (subgraph && graph.nodes.length > MAX_NODES) fail(`Subgraph node cap exceeded: ${graph.nodes.length}`);
  if (subgraph && graph.edges.length > MAX_EDGES) fail(`Subgraph edge cap exceeded: ${graph.edges.length}`);
  const nodeIds = new Set((baseGraph?.nodes ?? []).map((node) => node.id));
  const newNodeIds = new Set();
  for (const node of graph.nodes) {
    if (!node?.id || typeof node.id !== "string") fail("Graph node is missing an ID");
    if (newNodeIds.has(node.id)) fail(`Duplicate node ID: ${node.id}`);
    newNodeIds.add(node.id);
    nodeIds.add(node.id);
    if (!ALLOWED_NODE_TYPES.has(node.type)) fail(`Unsupported node type '${node.type}' on ${node.id}`);
  }
  const edgeKeys = new Set();
  const incident = new Set();
  for (const edge of graph.edges) {
    if (!ALLOWED_EDGE_TYPES.has(edge?.type)) fail(`Unsupported edge type '${edge?.type}'`);
    const key = edgeKey(edge);
    if (edgeKeys.has(key)) fail(`Duplicate edge: ${edge.source} -> ${edge.target} (${edge.type})`);
    edgeKeys.add(key);
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) fail(`Dangling edge: ${edge.source} -> ${edge.target} (${edge.type})`);
    incident.add(edge.source);
    incident.add(edge.target);
  }
  for (const node of graph.nodes.filter(isEnrichmentNode)) {
    if (!["simple", "moderate", "complex"].includes(node.complexity)) {
      fail(`Enrichment node has invalid or missing complexity: ${node.id}`);
    }
    if (!incident.has(node.id)) fail(`Orphan enrichment node: ${node.id}`);
  }
  for (const layer of graph.layers) {
    for (const nodeId of layer.nodeIds ?? []) if (!nodeIds.has(nodeId)) fail(`Dangling layer node ID '${nodeId}' in ${layer.id}`);
  }
  for (const step of graph.tour) {
    for (const nodeId of step.nodeIds ?? []) if (!nodeIds.has(nodeId)) fail(`Dangling tour node ID '${nodeId}' in ${step.title}`);
  }
  return true;
}

export function validateSubgraphContract(subgraph, baseGraph, inventory) {
  validateGraphTopology(subgraph, { baseGraph, subgraph: true });
  if ((subgraph.layers ?? []).length !== 0) fail("Format subgraph must not add a layer");
  const modules = subgraph.nodes.filter((node) => node.type === "module" && MODULE_IDS.has(node.id));
  if (modules.length !== 3 || MODULE_IDS.size !== new Set(modules.map((node) => node.id)).size) fail("Format subgraph must contain exactly three parser modules");
  const legacySteps = subgraph.tour.filter((step) => step.title === "Legacy Data Formats");
  if (legacySteps.length !== 1) fail("Format subgraph must contain exactly one Legacy Data Formats tour step");

  const byPath = baseFileIndex(baseGraph);
  const incident = new Set(subgraph.edges.flatMap((edge) => [edge.source, edge.target]));
  const requireConnected = (classification, expected) => {
    const records = inventory.files.filter((record) => record.classification === classification);
    if (records.length !== expected) fail(`${classification} count mismatch: expected ${expected}, got ${records.length}`);
    for (const record of records) {
      const nodeId = byPath.get(record.path);
      if (!nodeId) fail(`No base graph file node for ${record.path}`);
      if (!incident.has(nodeId)) fail(`No format graph relationship for ${record.path}`);
    }
  };
  requireConnected("verified-raw-resource-fork", BASELINE.rawResourceForks);
  requireConnected("semantic-scenario-file", BASELINE.semanticScenarioFiles);
  requireConnected("scenario-support-file", BASELINE.scenarioSupportFiles);
  return true;
}

export function calculateProvidenceOverlap(inventory, providenceInventory) {
  if (!Array.isArray(providenceInventory?.forks)) fail("Providence resource-fork inventory has no forks array");
  const sourceForks = providenceInventory.forks.filter((fork) =>
    /\/base\/realmz\/scenarios\/?$/i.test(normalizeRelativePath(String(fork.sourceRoot ?? ""))));
  const byKey = new Map();
  for (const fork of sourceForks) {
    const key = `${fork.scenario}/${normalizeRelativePath(String(fork.relativePath ?? fork.fileName ?? ""))}`;
    if (byKey.has(key)) fail(`Duplicate Providence source-corpus fork: ${key}`);
    byKey.set(key, fork);
  }
  const matches = [];
  for (const record of inventory.files) {
    const match = /^base\/Realmz\/Scenarios\/([^/]+)\/(.+)$/.exec(record.path);
    if (!match || !record.resourceFork?.valid) continue;
    const key = `${match[1]}/${match[2]}`;
    const providence = byKey.get(key);
    if (!providence) continue;
    const inventoryEntries = Number(record.resourceFork.entryCount ?? record.resourceFork.entries?.length ?? 0);
    const providenceEntries = Number(providence.resourceCount ?? providence.resources?.length ?? 0);
    if (inventoryEntries !== providenceEntries) fail(`Providence overlap entry mismatch for ${key}: ${inventoryEntries} vs ${providenceEntries}`);
    matches.push({ key, entries: inventoryEntries });
  }
  matches.sort((a, b) => compareText(a.key, b.key));
  return {
    forkFiles: matches.length,
    resourceEntries: matches.reduce((sum, match) => sum + match.entries, 0),
  };
}

export function validateProvidenceOverlap(inventory, providenceInventory) {
  const overlap = calculateProvidenceOverlap(inventory, providenceInventory);
  if (overlap.forkFiles !== BASELINE.providenceScenarioForkFiles) {
    fail(`Providence overlap fork mismatch: expected ${BASELINE.providenceScenarioForkFiles}, got ${overlap.forkFiles}`);
  }
  if (overlap.resourceEntries !== BASELINE.providenceScenarioEntries) {
    fail(`Providence overlap entry mismatch: expected ${BASELINE.providenceScenarioEntries}, got ${overlap.resourceEntries}`);
  }
  return overlap;
}

export function validateNoDuplicateFileLayers(graph) {
  const fileIds = new Set(graph.nodes.filter((node) => node.type === "file").map((node) => node.id));
  const memberships = new Map();
  for (const layer of graph.layers) {
    for (const nodeId of layer.nodeIds ?? []) {
      if (!fileIds.has(nodeId)) continue;
      const prior = memberships.get(nodeId);
      if (prior && prior !== layer.id) fail(`File node ${nodeId} belongs to multiple layers: ${prior}, ${layer.id}`);
      memberships.set(nodeId, layer.id);
    }
  }
  return true;
}

export function assertBasePreserved(baseGraph, mergedGraph) {
  const mergedNodes = new Map(mergedGraph.nodes.map((node) => [node.id, node]));
  for (const node of baseGraph.nodes) {
    if (!mergedNodes.has(node.id)) fail(`Base node was not preserved: ${node.id}`);
    if (stableJson(mergedNodes.get(node.id)) !== stableJson(node)) fail(`Base node changed during merge: ${node.id}`);
  }
  const mergedEdges = new Map(mergedGraph.edges.map((edge) => [edgeKey(edge), edge]));
  for (const edge of baseGraph.edges) {
    const key = edgeKey(edge);
    if (!mergedEdges.has(key)) fail(`Base edge was not preserved: ${edge.source} -> ${edge.target} (${edge.type})`);
    if (stableJson(mergedEdges.get(key)) !== stableJson(edge)) fail(`Base edge changed during merge: ${key}`);
  }
  const mergedLayers = new Map(mergedGraph.layers.map((layer) => [layer.id, layer]));
  for (const layer of baseGraph.layers) {
    const merged = mergedLayers.get(layer.id);
    if (!merged) fail(`Base layer was not preserved: ${layer.id}`);
    for (const key of Object.keys(layer).filter((key) => key !== "nodeIds")) {
      if (stableJson(merged[key]) !== stableJson(layer[key])) fail(`Base layer metadata changed: ${layer.id}.${key}`);
    }
    const mergedIds = new Set(merged.nodeIds ?? []);
    for (const nodeId of layer.nodeIds ?? []) if (!mergedIds.has(nodeId)) fail(`Base layer membership was not preserved: ${layer.id} -> ${nodeId}`);
  }
  const mergedTour = new Map(mergedGraph.tour.map((step) => [step.title, step]));
  for (const step of baseGraph.tour) {
    const merged = mergedTour.get(step.title);
    if (!merged) fail(`Base tour step was not preserved: ${step.title}`);
    for (const key of Object.keys(step).filter((key) => !["nodeIds", "order"].includes(key))) {
      if (stableJson(merged[key]) !== stableJson(step[key])) fail(`Base tour content changed: ${step.title}.${key}`);
    }
    const mergedIds = new Set(merged.nodeIds ?? []);
    for (const nodeId of step.nodeIds ?? []) if (!mergedIds.has(nodeId)) fail(`Base tour node was not preserved: ${step.title} -> ${nodeId}`);
  }
  return true;
}

export function restoreFileFromSnapshot(snapshotPath, targetPath) {
  const bytes = fs.readFileSync(snapshotPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temporary = `${targetPath}.restore-${process.pid}`;
  fs.writeFileSync(temporary, bytes);
  fs.renameSync(temporary, targetPath);
  return sha256Bytes(bytes);
}

function parseCargoVersion(manifestPath) {
  const match = /^version\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(manifestPath, "utf8"));
  return match?.[1] ?? "unknown";
}

export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--canonicalize") { options.canonicalize = true; continue; }
    if (!token.startsWith("--")) fail(`Unexpected argument: ${token}`);
    const equal = token.indexOf("=");
    const key = token.slice(2, equal >= 0 ? equal : undefined);
    const value = equal >= 0 ? token.slice(equal + 1) : argv[++index];
    if (!value || value.startsWith("--")) fail(`Missing value for --${key}`);
    if (!["project-root", "providence-root", "phase"].includes(key)) fail(`Unknown argument: --${key}`);
    options[key] = value;
  }
  for (const key of ["project-root", "providence-root", "phase"]) if (!options[key]) fail(`Missing required argument: --${key}`);
  if (!["premerge", "postmerge"].includes(options.phase)) fail("--phase must be premerge or postmerge");
  if (options.canonicalize && options.phase !== "postmerge") fail("--canonicalize is valid only for postmerge");
  return options;
}

function validateProvenance({ projectRoot, providenceRoot, inventory, graph, meta }) {
  const realmzCommit = gitHead(projectRoot);
  const providenceCommit = gitHead(providenceRoot);
  if (inventory.source.realmzCommit !== realmzCommit) fail("Inventory Realmz commit does not match HEAD");
  if (inventory.source.providenceCommit !== providenceCommit) fail("Inventory Providence commit does not match HEAD");
  if (meta.gitCommitHash !== realmzCommit) fail(".ua/meta.json does not match Realmz HEAD");
  if (graph.project?.gitCommitHash !== realmzCommit) fail("Knowledge graph project.gitCommitHash does not match Realmz HEAD");
  return { realmzCommit, providenceCommit };
}

function validateMergedGraph(mergedGraph, baselineGraph, subgraph, inventory) {
  validateGraphTopology(mergedGraph);
  assertBasePreserved(baselineGraph, mergedGraph);
  validateNoDuplicateFileLayers(mergedGraph);
  const legacy = mergedGraph.tour.filter((step) => step.title === "Legacy Data Formats");
  if (legacy.length !== 1) fail(`Merged graph must expose one Legacy Data Formats tour step, got ${legacy.length}`);
  const mergedNodeIds = new Set(mergedGraph.nodes.map((node) => node.id));
  const mergedEdgeKeys = new Set(mergedGraph.edges.map(edgeKey));
  for (const node of subgraph.nodes) if (!mergedNodeIds.has(node.id)) fail(`Subgraph node missing after merge: ${node.id}`);
  for (const edge of subgraph.edges) if (!mergedEdgeKeys.has(edgeKey(edge))) fail(`Subgraph edge missing after merge: ${edgeKey(edge)}`);
  validateSubgraphContract(subgraph, baselineGraph, inventory);
  return true;
}

export function runValidation(options) {
  const projectRoot = fs.realpathSync(path.resolve(options["project-root"]));
  const providenceRoot = fs.realpathSync(path.resolve(options["providence-root"]));
  const uaRoot = path.join(projectRoot, ".ua");
  const inventoryPath = path.join(uaRoot, "realmz-format-inventory.json");
  const subgraphPath = path.join(uaRoot, "realmz-format-knowledge-graph.json");
  const graphPath = path.join(uaRoot, "knowledge-graph.json");
  const metaPath = path.join(uaRoot, "meta.json");
  const baselinePath = path.join(uaRoot, "baseline", "source-knowledge-graph.json");
  const providenceInventoryPath = path.join(providenceRoot, "docs", "generated", "resource-fork-inventory.json");
  const inventory = readJson(inventoryPath, "format inventory");
  const subgraph = readJson(subgraphPath, "format subgraph");
  const currentGraph = readJson(graphPath, "knowledge graph");
  const meta = readJson(metaPath, "Understand Anything metadata");
  const baselineGraph = options.phase === "postmerge"
    ? readJson(baselinePath, "baseline source graph")
    : currentGraph;
  const providenceInventory = readJson(providenceInventoryPath, "Providence resource-fork inventory");

  validateInventoryStructure(inventory);
  validateBaselineCounts(inventory);
  validateSubgraphContract(subgraph, baselineGraph, inventory);
  validatePrivacy(subgraph);
  const overlap = validateProvidenceOverlap(inventory, providenceInventory);
  const commits = validateProvenance({ projectRoot, providenceRoot, inventory, graph: currentGraph, meta });
  if (options.phase === "premerge") {
    return { phase: "premerge", overlap, commits };
  }

  validateMergedGraph(currentGraph, baselineGraph, subgraph, inventory);
  let mergedGraph = currentGraph;
  if (options.canonicalize) {
    mergedGraph = canonicalizeGraph(currentGraph);
    atomicWriteJson(graphPath, mergedGraph);
    validateMergedGraph(mergedGraph, baselineGraph, subgraph, inventory);
  }

  const generatedAt = mergedGraph.project?.analyzedAt;
  if (typeof generatedAt !== "string" || !generatedAt) fail("Merged graph analyzedAt is missing");
  const hashes = {
    baseGraphSha256: sha256File(baselinePath),
    inventorySha256: sha256File(inventoryPath),
    mergedGraphSha256: sha256File(graphPath),
    subgraphSha256: sha256File(subgraphPath),
  };
  const bridgeVersion = parseCargoVersion(path.join(uaRoot, "tools", "providence-bridge", "Cargo.toml"));
  const lock = {
    schemaVersion: CONTRACT_VERSION,
    generatedAt,
    realmzCommit: commits.realmzCommit,
    providenceCommit: commits.providenceCommit,
    hashes,
    generators: {
      contract: GENERATOR_VERSION,
      inventory: inventory.generatorVersion,
      providenceBridge: bridgeVersion,
      subgraph: GENERATOR_VERSION,
      validator: VALIDATOR_VERSION,
      merger: "merge-subdomain-graphs.py",
    },
  };
  const report = {
    schemaVersion: CONTRACT_VERSION,
    generatedAt,
    status: "passed",
    phase: "postmerge",
    counts: { ...inventory.summary, providenceOverlapForkFiles: overlap.forkFiles, providenceOverlapEntries: overlap.resourceEntries },
    graphDeltas: {
      nodes: mergedGraph.nodes.length - baselineGraph.nodes.length,
      edges: mergedGraph.edges.length - baselineGraph.edges.length,
      layers: mergedGraph.layers.length - baselineGraph.layers.length,
      tourSteps: mergedGraph.tour.length - baselineGraph.tour.length,
    },
    diagnostics: [],
    skippedFiles: [],
    validation: {
      passed: true,
      checks: [
        "inventory-schema", "locked-counts", "provenance", "privacy", "providence-overlap",
        "subgraph-topology", "connectivity", "base-preservation", "layer-membership", "dashboard-tour",
      ],
    },
  };
  atomicWriteJson(path.join(uaRoot, "format-enrichment.lock.json"), lock);
  atomicWriteJson(path.join(uaRoot, "format-enrichment-report.json"), report);
  return { phase: "postmerge", overlap, commits, hashes, lock, report };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const result = runValidation(parseArgs(process.argv.slice(2)));
    process.stdout.write(`Realmz format enrichment ${result.phase} validation passed\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
