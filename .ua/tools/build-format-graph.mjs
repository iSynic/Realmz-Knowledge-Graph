import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_EDGE_TYPES,
  ALLOWED_NODE_TYPES,
  atomicWriteJson,
  assertPathWithin,
  normalizeRelativePath,
  resourceTypeHex,
  stableJson,
  stablePathId,
} from "./format-contract.mjs";

export const MAX_NODES = 1000;
export const MAX_EDGES = 10000;

const PARSER_MODULES = Object.freeze([
  {
    id: "module:realmz-format:resource-fork",
    name: "Resource Fork Parser",
    summary: "Validates Macintosh resource-fork containers and indexes their type and ID directory without retaining resource payloads.",
    tags: ["realmz-format", "resource-fork", "metadata"],
  },
  {
    id: "module:realmz-format:preview-codec",
    name: "Resource Preview Codecs",
    summary: "Reports metadata-only preview validation for supported Macintosh resource types such as PICT, cicn, snd, and text resources.",
    tags: ["realmz-format", "resource-preview", "metadata"],
  },
  {
    id: "module:realmz-format:native-record",
    name: "Realmz Native Record Parser",
    summary: "Validates Providence-backed Realmz data-family records and reports aggregate geometry without retaining semantic record values.",
    tags: ["realmz-format", "native-record", "providence"],
  },
]);

const POSITIVE_STATUS = /^(?:ok|valid|validated|success|successful|parsed|decoded|previewed|supported|accepted)(?:$|[:/_-])/i;
const NEGATIVE_STATUS = /(?:error|fail|invalid|malformed|unsupported|unparsed|unknown|skipped|missing)/i;
const SOURCE_EXTENSIONS = /\.(?:c|cc|cpp|h|hh|hpp|m|mm|py|rs|swift|java|js|ts)$/i;

const RESOURCE_SYMBOLS = Object.freeze({
  "PICT": "PICT",
  "cicn": "cicn",
  "snd ": "snd",
  "STR#": "STR",
  "TEXT": "TEXT",
  "styl": "styl",
  "vers": "vers",
  "MENU": "MENU",
  "MBAR": "MBAR",
  "ppat": "ppat",
  "crsr": "crsr",
  "FONT": "FONT",
  "FOND": "FOND",
  "ALRT": "ALRT",
  "DLOG": "DLOG",
});

function compareStrings(a, b) {
  return String(a).localeCompare(String(b), "en", { sensitivity: "variant" });
}

function sortById(items) {
  return [...items].sort((a, b) => compareStrings(a.id, b.id));
}

function normalizePath(value) {
  return normalizeRelativePath(String(value ?? ""));
}

function safeRelativePath(projectRoot, value) {
  const normalized = normalizePath(value);
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return null;
  try {
    const resolved = assertPathWithin(projectRoot, path.resolve(projectRoot, normalized));
    const root = path.resolve(projectRoot);
    const relative = normalizePath(path.relative(root, resolved));
    if (!relative || relative === "." || relative.startsWith("../") || relative === "..") return null;
    return relative;
  } catch {
    return null;
  }
}

function numericId(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^[-+]?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function typeFromHex(value) {
  if (typeof value !== "string" || !/^(?:0x)?[0-9a-f]{8}$/i.test(value.trim())) return null;
  const hex = value.trim().replace(/^0x/i, "");
  return Buffer.from(hex, "hex").toString("latin1");
}

function resourceTypeFromValue(value) {
  if (value == null) return null;
  if (typeof value === "object" && !Array.isArray(value)) {
    for (const key of ["type", "resourceType", "typeCode", "code", "name"]) {
      const nested = resourceTypeFromValue(value[key]);
      if (nested) return nested;
    }
    if (Array.isArray(value.bytes) && value.bytes.length === 4 && value.bytes.every((byte) => Number.isInteger(byte))) {
      return Buffer.from(value.bytes).toString("latin1");
    }
    for (const key of ["typeHex", "resourceTypeHex", "hex"]) {
      const fromHex = typeFromHex(value[key]);
      if (fromHex) return fromHex;
    }
    return null;
  }
  const text = String(value);
  return typeFromHex(text) ?? (Buffer.byteLength(text, "latin1") === 4 ? text : null);
}

function resourceEntryId(entry) {
  if (!entry || typeof entry !== "object") return null;
  for (const key of ["id", "resourceId", "resourceID", "resource_id"]) {
    const id = numericId(entry[key]);
    if (id !== null) return id;
  }
  return null;
}

function resourceEntryLength(entry) {
  if (!entry || typeof entry !== "object") return null;
  for (const key of ["length", "sizeBytes", "dataLength", "size"]) {
    const value = numericId(entry[key]);
    if (value !== null && value >= 0) return value;
  }
  return null;
}

function nestedEntries(value, hintedType = null) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    if (entry && typeof entry === "object" && hintedType && !entry.type && !entry.resourceType && !entry.typeCode) {
      return { ...entry, type: hintedType };
    }
    return entry;
  });
}

function collectResourceEntries(resourceFork) {
  if (!resourceFork || typeof resourceFork !== "object") return [];
  const result = [];
  for (const key of ["entries", "resources", "items"]) result.push(...nestedEntries(resourceFork[key]));

  const collections = [resourceFork.types, resourceFork.resourceTypes, resourceFork.typeEntries];
  for (const collection of collections) {
    if (Array.isArray(collection)) {
      for (const typeRecord of collection) {
        if (typeof typeRecord === "string") continue;
        const hintedType = resourceTypeFromValue(typeRecord);
        for (const key of ["entries", "resources", "items"]) {
          result.push(...nestedEntries(typeRecord?.[key], hintedType));
        }
      }
    } else if (collection && typeof collection === "object") {
      for (const [typeKey, typeRecord] of Object.entries(collection)) {
        for (const key of ["entries", "resources", "items"]) {
          result.push(...nestedEntries(typeRecord?.[key], typeKey));
        }
      }
    }
  }

  const seen = new Set();
  return result.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const type = resourceTypeFromValue(entry);
    const id = resourceEntryId(entry);
    const hash = typeof entry.sha256 === "string" ? entry.sha256 : "";
    const key = `${type ?? ""}\u0000${id ?? ""}\u0000${resourceEntryLength(entry) ?? ""}\u0000${hash}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectResourceTypes(resourceFork, entries) {
  const types = new Map();
  const add = (value, evidence = "entry") => {
    const type = resourceTypeFromValue(value);
    if (!type) return;
    const hex = resourceTypeHex(type);
    const record = types.get(hex) ?? { type, hex, evidence: new Set() };
    record.evidence.add(evidence);
    types.set(hex, record);
  };

  for (const entry of entries) add(entry, "entry");
  if (resourceFork && typeof resourceFork === "object") {
    for (const key of ["types", "resourceTypes", "typeCounts", "counts"]) {
      const collection = resourceFork[key];
      if (Array.isArray(collection)) {
        for (const item of collection) add(item, "type-table");
      } else if (collection && typeof collection === "object") {
        for (const item of Object.keys(collection)) add(item, "type-table");
      }
    }
  }
  return [...types.values()].sort((a, b) => compareStrings(a.hex, b.hex));
}

function nativeFamilies(record) {
  const native = record?.native;
  if (!native || typeof native !== "object") return [];
  const values = [];
  for (const key of ["family", "familyName", "familyId", "dataFamily", "parserFamily", "format"]) {
    if (native[key] !== undefined) values.push(native[key]);
  }
  for (const key of ["families", "dataFamilies"]) {
    if (Array.isArray(native[key])) values.push(...native[key]);
  }
  const names = new Map();
  for (const value of values) {
    const name = typeof value === "object" && value !== null
      ? value.name ?? value.label ?? value.id
      : value;
    if (typeof name !== "string") continue;
    const cleaned = name.trim();
    if (!cleaned || /^(?:unknown|none|null|unsupported)$/i.test(cleaned)) continue;
    names.set(cleaned.toLowerCase(), cleaned);
  }
  return [...names.values()].sort(compareStrings);
}

function statusIsPositive(value) {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  if (NEGATIVE_STATUS.test(value)) return false;
  return POSITIVE_STATUS.test(value) || /\b(?:ok|valid|parsed|decoded|success)\b/i.test(value);
}

function nativeIsSuccessful(record) {
  const native = record?.native;
  if (!native || typeof native !== "object") return false;
  if (native.valid === true || native.ok === true || native.parsed === true) return true;
  for (const key of ["status", "parserStatus", "result"]) {
    if (statusIsPositive(native[key])) return true;
  }
  return false;
}

function resourceForkIsValid(record) {
  const fork = record?.resourceFork;
  if (!fork || typeof fork !== "object") return false;
  if (fork.valid === true || fork.ok === true || fork.parsed === true) return true;
  if (statusIsPositive(fork.status) || statusIsPositive(fork.parserStatus)) return true;
  return ["verified-wrapper", "verified-raw-resource-fork"].includes(record.classification);
}

function previewIsSuccessful(entry) {
  if (!entry || typeof entry !== "object") return false;
  for (const key of ["previewStatus", "preview", "codecStatus", "decodeStatus"]) {
    if (statusIsPositive(entry[key])) return true;
  }
  return entry.previewValid === true || entry.decoded === true || entry.previewed === true;
}

function scenarioPathFor(filePath) {
  const parts = normalizePath(filePath).split("/");
  const index = parts.indexOf("Scenarios");
  if (parts[0] !== "base" || parts[1] !== "Realmz" || index < 0 || !parts[index + 1]) return null;
  return parts.slice(0, index + 2).join("/");
}

function slug(value) {
  const output = String(value).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return output || stablePathId(String(value));
}

function familyNodeId(family) {
  return `concept:realmz-native-family:${slug(family)}`;
}

function scenarioNodeId(scenarioPath) {
  return `concept:realmz-scenario:${stablePathId(scenarioPath)}`;
}

function resourceTypeNodeId(type) {
  return `concept:realmz-resource-type:${resourceTypeHex(type)}`;
}

function resourceEntryNodeId(type, id) {
  const sign = id < 0 ? `m${Math.abs(id)}` : `p${id}`;
  return `concept:realmz-resource-entry:${resourceTypeHex(type)}:${sign}`;
}

function edgeKey(edge) {
  return `${edge.source}\u0000${edge.target}\u0000${edge.type}`;
}

function quoteContains(text, value) {
  return [`"${value}"`, `'${value}'`, `\`${value}\``].some((literal) => text.includes(literal));
}

function resourceSymbol(type) {
  return RESOURCE_SYMBOLS[type] ?? type.replace(/[^A-Za-z0-9]/g, "").trim();
}

function sourceHasResourceType(text, type) {
  if (quoteContains(text, type)) return true;
  const symbol = resourceSymbol(type);
  if (!symbol) return false;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:ResourceDASM::)?RESOURCE_TYPE_${escaped}\\b`).test(text);
}

function sourceReferencesResourcePair(text, type, id) {
  if (!sourceHasResourceType(text, type)) return false;
  const token = String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const idPattern = new RegExp(`(?<![0-9])${token}(?![0-9])`);
  return text.split(/\r?\n/).some((line) => sourceHasResourceType(line, type) && idPattern.test(line));
}

function baseFileIndex(baseGraph) {
  const ids = new Set();
  const byPath = new Map();
  for (const node of baseGraph?.nodes ?? []) {
    if (node?.type !== "file" || typeof node.id !== "string") continue;
    ids.add(node.id);
    const filePath = node.filePath ?? (node.id.startsWith("file:") ? node.id.slice(5) : null);
    if (filePath) byPath.set(normalizePath(filePath), node.id);
  }
  return { ids, byPath };
}

function sourceFiles(baseGraph, projectRoot) {
  const result = [];
  for (const node of baseGraph?.nodes ?? []) {
    if (node?.type !== "file" || typeof node.id !== "string") continue;
    const filePath = normalizePath(node.filePath ?? (node.id.startsWith("file:") ? node.id.slice(5) : ""));
    if (!SOURCE_EXTENSIONS.test(filePath)) continue;
    if (!filePath.startsWith("src/") && !filePath.startsWith("scripts/")) continue;
    const safePath = safeRelativePath(projectRoot, filePath);
    if (!safePath) continue;
    try {
      result.push({ id: node.id, filePath, text: fs.readFileSync(path.join(projectRoot, safePath), "utf8") });
    } catch {
      // The graph may refer to a source file that is unavailable in a fixture.
    }
  }
  return result.sort((a, b) => compareStrings(a.id, b.id));
}

function fileRecordPath(record, projectRoot) {
  return safeRelativePath(projectRoot, record?.path);
}

function addNode(nodes, node, priority) {
  if (!ALLOWED_NODE_TYPES.has(node.type)) throw new Error(`Unsupported node type: ${node.type}`);
  if (!nodes.has(node.id)) nodes.set(node.id, {
    ...node,
    complexity: node.complexity ?? "moderate",
    _priority: priority,
  });
}

function addEdge(edges, edge, priority) {
  if (!ALLOWED_EDGE_TYPES.has(edge.type)) throw new Error(`Unsupported edge type: ${edge.type}`);
  const key = edgeKey(edge);
  const existing = edges.get(key);
  if (!existing || priority > existing._priority) edges.set(key, { ...edge, _priority: priority });
}

function publicNode(node) {
  const { _priority, ...result } = node;
  return result;
}

function publicEdge(edge) {
  const { _priority, ...result } = edge;
  return result;
}

function selectNodes(nodes) {
  const moduleIds = new Set(PARSER_MODULES.map((module) => module.id));
  const selected = new Set([...moduleIds].filter((id) => nodes.has(id)));
  const candidates = [...nodes.values()]
    .filter((node) => !moduleIds.has(node.id))
    .sort((a, b) => (b._priority - a._priority) || compareStrings(a.id, b.id));
  for (const node of candidates) {
    if (selected.size >= MAX_NODES) break;
    selected.add(node.id);
  }
  return selected;
}

function selectEdges(edges, selectedNodeIds, baseNodeIds) {
  const known = new Set([...selectedNodeIds, ...baseNodeIds]);
  const candidates = [...edges.values()]
    .filter((edge) => known.has(edge.source) && known.has(edge.target))
    .sort((a, b) => (b._priority - a._priority) || compareStrings(edgeKey(a), edgeKey(b)));
  const selected = new Map();
  const reserveIncident = (nodeId) => {
    if ([...selected.values()].some((edge) => edge.source === nodeId || edge.target === nodeId)) return;
    const candidate = candidates.find((edge) => edge.source === nodeId || edge.target === nodeId);
    if (candidate) selected.set(edgeKey(candidate), candidate);
  };
  for (const nodeId of [...selectedNodeIds].sort(compareStrings)) reserveIncident(nodeId);
  for (const edge of candidates) {
    if (selected.size >= MAX_EDGES) break;
    selected.set(edgeKey(edge), edge);
  }
  return [...selected.values()];
}

function cleanSelectedNodes(nodes, selectedNodeIds, selectedEdges) {
  const incident = new Set();
  for (const edge of selectedEdges) {
    incident.add(edge.source);
    incident.add(edge.target);
  }
  const moduleIds = new Set(PARSER_MODULES.map((module) => module.id));
  return sortById([...selectedNodeIds]
    .filter((id) => moduleIds.has(id) || incident.has(id))
    .map((id) => publicNode(nodes.get(id))));
}

function buildSourceEvidence({ baseGraph, projectRoot, familyFiles, resourceTypes }) {
  const sources = sourceFiles(baseGraph, projectRoot);
  const familyEvidence = new Map();
  const typeEvidence = new Map();
  const pairEvidence = new Set();
  for (const source of sources) {
    for (const [family, filenames] of familyFiles) {
      if ([...filenames].some((filename) => quoteContains(source.text, filename))) {
        const key = `${source.id}\u0000${family}`;
        familyEvidence.set(key, source.id);
      }
    }
    for (const resourceType of resourceTypes) {
      if (sourceHasResourceType(source.text, resourceType.type)) {
        const key = `${source.id}\u0000${resourceType.hex}`;
        typeEvidence.set(key, source.id);
        pairEvidence.add(key);
      }
    }
  }
  return { familyEvidence, typeEvidence, pairEvidence, sources };
}

export function buildFormatGraph({ projectRoot, baseGraph, inventory }) {
  if (!baseGraph || typeof baseGraph !== "object") throw new Error("A base knowledge graph is required");
  if (!inventory || !Array.isArray(inventory.files)) throw new Error("The inventory must contain a files array");
  const resolvedProjectRoot = path.resolve(projectRoot ?? process.cwd());
  const { ids: baseFileIds, byPath: baseFiles } = baseFileIndex(baseGraph);
  const nodes = new Map();
  const edges = new Map();
  const records = [];
  const scenarioGroups = new Map();
  const familyFiles = new Map();
  const resourceRecords = [];
  const allResourceTypes = new Map();

  for (const parser of PARSER_MODULES) {
    addNode(nodes, {
      id: parser.id,
      type: "module",
      name: parser.name,
      summary: parser.summary,
      tags: parser.tags,
      complexity: "moderate",
    }, 1000);
  }

  for (const record of [...inventory.files].sort((a, b) => compareStrings(a?.path, b?.path))) {
    const relativePath = fileRecordPath(record, resolvedProjectRoot);
    if (!relativePath) continue;
    const fileId = baseFiles.get(relativePath) ?? `file:${relativePath}`;
    if (!baseFileIds.has(fileId)) continue;
    const scenarioPath = scenarioPathFor(relativePath);
    const entries = collectResourceEntries(record.resourceFork);
    const resourceTypes = collectResourceTypes(record.resourceFork, entries);
    const families = nativeFamilies(record);
    const nativeSuccess = nativeIsSuccessful(record);
    const resourceValid = resourceForkIsValid(record);
    const fileRecord = { record, relativePath, fileId, scenarioPath, entries, resourceTypes, families, nativeSuccess, resourceValid };
    records.push(fileRecord);

    if (scenarioPath) {
      const group = scenarioGroups.get(scenarioPath) ?? { files: new Set(), records: [] };
      group.files.add(fileId);
      group.records.push(fileRecord);
      scenarioGroups.set(scenarioPath, group);
    }
    if (nativeSuccess) {
      for (const family of families) {
        const set = familyFiles.get(family) ?? new Set();
        set.add(path.posix.basename(relativePath));
        set.add(relativePath);
        familyFiles.set(family, set);
      }
    }
    if (resourceValid) {
      resourceRecords.push(fileRecord);
      for (const resourceType of resourceTypes) {
        const existing = allResourceTypes.get(resourceType.hex) ?? resourceType;
        allResourceTypes.set(resourceType.hex, existing);
      }
    }
  }

  const sourceEvidence = buildSourceEvidence({
    baseGraph,
    projectRoot: resolvedProjectRoot,
    familyFiles,
    resourceTypes: [...allResourceTypes.values()].sort((a, b) => compareStrings(a.hex, b.hex)),
  });

  for (const [scenarioPath, group] of [...scenarioGroups.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    const id = scenarioNodeId(scenarioPath);
    addNode(nodes, {
      id,
      type: "concept",
      name: `Realmz Scenario: ${path.posix.basename(scenarioPath)}`,
      summary: "A preserved Realmz scenario directory grouped from its existing data and resource-fork files.",
      tags: ["realmz-format", "scenario", "game-data"],
    }, 850);
    for (const fileId of [...group.files].sort(compareStrings)) {
      addEdge(edges, { source: id, target: fileId, type: "contains", direction: "forward", weight: 1 }, 850);
    }
  }

  const familyNodeIds = new Map();
  for (const family of [...familyFiles.keys()].sort(compareStrings)) {
    const id = familyNodeId(family);
    familyNodeIds.set(family, id);
    addNode(nodes, {
      id,
      type: "concept",
      name: `Realmz Data Family: ${family}`,
      summary: "A Providence-recognized Realmz native data family represented by one or more preserved files.",
      tags: ["realmz-format", "native-record", "game-data"],
    }, 800);
    for (const fileRecord of records.filter((item) => item.nativeSuccess && item.families.includes(family)).sort((a, b) => compareStrings(a.fileId, b.fileId))) {
      addEdge(edges, { source: id, target: fileRecord.fileId, type: "contains", direction: "forward", weight: 1 }, 800);
    }
  }

  const resourceTypeNodeIds = new Map();
  for (const resourceType of [...allResourceTypes.values()].sort((a, b) => compareStrings(a.hex, b.hex))) {
    const id = resourceTypeNodeId(resourceType.type);
    resourceTypeNodeIds.set(resourceType.hex, id);
    const display = resourceType.type.replace(/\s+$/g, "") || "(space)";
    addNode(nodes, {
      id,
      type: "concept",
      name: `Macintosh Resource Type: ${display}`,
      summary: `A four-byte Macintosh resource type indexed from preserved Realmz resource forks (${resourceType.hex}).`,
      tags: ["realmz-format", "resource-fork", "resource-type"],
    }, 750);
  }

  const notableEntries = new Map();
  for (const fileRecord of resourceRecords.sort((a, b) => compareStrings(a.fileId, b.fileId))) {
    for (const resourceType of fileRecord.resourceTypes) {
      const typeNodeId = resourceTypeNodeIds.get(resourceType.hex);
      if (!typeNodeId) continue;
      addEdge(edges, { source: fileRecord.fileId, target: typeNodeId, type: "contains", direction: "forward", weight: 1 }, 700);
    }
    for (const entry of fileRecord.entries) {
      const type = resourceTypeFromValue(entry);
      const id = resourceEntryId(entry);
      if (!type || id === null) continue;
      const hex = resourceTypeHex(type);
      const sourcePair = sourceEvidence.sources.some((source) => sourceReferencesResourcePair(source.text, type, id));
      const documented = entry.notable === true || entry.sourceReferenced === true || entry.referenced === true ||
        Boolean(entry.semanticRole || entry.documentedSemanticRole || entry.providenceRole || entry.role);
      if (!documented && !sourcePair) continue;
      const nodeId = resourceEntryNodeId(type, id);
      const current = notableEntries.get(nodeId) ?? { type, id, roles: new Set(), preview: false, sourcePair: false };
      for (const key of ["semanticRole", "documentedSemanticRole", "providenceRole", "role"]) {
        if (typeof entry[key] === "string" && entry[key].trim()) current.roles.add(entry[key].trim());
      }
      current.preview ||= previewIsSuccessful(entry);
      current.sourcePair ||= sourcePair;
      notableEntries.set(nodeId, current);
      addEdge(edges, { source: fileRecord.fileId, target: nodeId, type: "contains", direction: "forward", weight: 0.9 }, 500);
    }
  }

  for (const [nodeId, entry] of [...notableEntries.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    const displayType = entry.type.replace(/\s+$/g, "") || "(space)";
    const tags = ["realmz-format", "resource-entry", displayType];
    if (entry.preview) tags.push("preview-supported");
    if (entry.sourcePair) tags.push("source-referenced");
    for (const role of [...entry.roles].sort(compareStrings)) tags.push(`role:${role}`);
    addNode(nodes, {
      id: nodeId,
      type: "concept",
      name: `${displayType} resource ${entry.id}`,
      summary: "A notable Macintosh resource entry identified by documented parser semantics or an exact source reference.",
      tags,
    }, 400);
  }

  const resourceTypeList = [...allResourceTypes.values()].sort((a, b) => compareStrings(a.hex, b.hex));
  for (const fileRecord of resourceRecords) {
    const previewValid = fileRecord.entries.some(previewIsSuccessful);
    if (fileRecord.resourceValid) {
      addEdge(edges, { source: "module:realmz-format:resource-fork", target: fileRecord.fileId, type: "validates", direction: "forward", weight: 1 }, 650);
    }
    if (previewValid) {
      addEdge(edges, { source: "module:realmz-format:preview-codec", target: fileRecord.fileId, type: "validates", direction: "forward", weight: 0.9 }, 620);
    }
  }
  for (const fileRecord of records) {
    if (fileRecord.nativeSuccess) {
      addEdge(edges, { source: "module:realmz-format:native-record", target: fileRecord.fileId, type: "validates", direction: "forward", weight: 1 }, 650);
    }
  }

  for (const resourceType of resourceTypeList) {
    const typeNodeId = resourceTypeNodeIds.get(resourceType.hex);
    if (!typeNodeId) continue;
    addEdge(edges, { source: "module:realmz-format:resource-fork", target: typeNodeId, type: "defines_schema", direction: "forward", weight: 0.8 }, 580);
    if (resourceRecords.some((record) => record.entries.some((entry) => resourceTypeFromValue(entry) === resourceType.type && previewIsSuccessful(entry)))) {
      addEdge(edges, { source: "module:realmz-format:preview-codec", target: typeNodeId, type: "defines_schema", direction: "forward", weight: 0.8 }, 570);
    }
  }
  for (const family of [...familyNodeIds.keys()].sort(compareStrings)) {
    addEdge(edges, { source: "module:realmz-format:native-record", target: familyNodeIds.get(family), type: "defines_schema", direction: "forward", weight: 0.8 }, 580);
  }

  // These dependencies keep all three parser modules connected even for a
  // deliberately empty or synthetic inventory.
  addEdge(edges, {
    source: "module:realmz-format:preview-codec",
    target: "module:realmz-format:resource-fork",
    type: "depends_on",
    direction: "forward",
    weight: 0.6,
  }, 1000);
  addEdge(edges, {
    source: "module:realmz-format:native-record",
    target: "module:realmz-format:resource-fork",
    type: "depends_on",
    direction: "forward",
    weight: 0.6,
  }, 1000);

  for (const source of sourceEvidence.sources) {
    for (const [family, familyNode] of familyNodeIds) {
      const filenames = familyFiles.get(family) ?? new Set();
      if ([...filenames].some((filename) => quoteContains(source.text, filename))) {
        addEdge(edges, { source: source.id, target: familyNode, type: "reads_from", direction: "forward", weight: 0.7 }, 450);
      }
    }
    for (const resourceType of resourceTypeList) {
      const typeNode = resourceTypeNodeIds.get(resourceType.hex);
      if (typeNode && sourceHasResourceType(source.text, resourceType.type)) {
        addEdge(edges, { source: source.id, target: typeNode, type: "reads_from", direction: "forward", weight: 0.7 }, 450);
      }
    }
  }

  const selectedNodeIds = selectNodes(nodes);
  const selectedEdges = selectEdges(edges, selectedNodeIds, baseFileIds);
  const finalNodes = cleanSelectedNodes(nodes, selectedNodeIds, selectedEdges);
  const finalNodeIds = new Set(finalNodes.map((node) => node.id));
  const finalEdges = selectedEdges
    .filter((edge) => (finalNodeIds.has(edge.source) || baseFileIds.has(edge.source)) && (finalNodeIds.has(edge.target) || baseFileIds.has(edge.target)))
    .map(publicEdge)
    .sort((a, b) => compareStrings(edgeKey(a), edgeKey(b)));
  const tourNodeIds = [...new Set([
    ...finalNodes.map((node) => node.id),
    ...finalEdges.flatMap((edge) => [edge.source, edge.target]).filter((id) => baseFileIds.has(id)),
  ])].sort(compareStrings);

  const graph = {
    version: "1.0.0",
    project: { ...(baseGraph.project ?? {}) },
    nodes: finalNodes,
    edges: finalEdges,
    layers: [],
    tour: [{
      order: 1,
      title: "Legacy Data Formats",
      description: "Trace preserved Realmz scenarios, native data families, Macintosh resource types, and the Providence-backed parser relationships that explain how the legacy files are consumed.",
      nodeIds: tourNodeIds,
      languageLesson: "The format graph separates container validation, preview codecs, and native record parsing while retaining only metadata and evidence-backed relationships.",
    }],
  };

  if (graph.nodes.length > MAX_NODES) throw new Error(`Graph node cap exceeded: ${graph.nodes.length} > ${MAX_NODES}`);
  if (graph.edges.length > MAX_EDGES) throw new Error(`Graph edge cap exceeded: ${graph.edges.length} > ${MAX_EDGES}`);
  for (const node of graph.nodes) {
    if (!ALLOWED_NODE_TYPES.has(node.type)) throw new Error(`Unsupported output node type: ${node.type}`);
  }
  for (const edge of graph.edges) {
    if (!ALLOWED_EDGE_TYPES.has(edge.type)) throw new Error(`Unsupported output edge type: ${edge.type}`);
  }
  return graph;
}

export function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) throw new Error(`Unexpected argument: ${key}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    args[key.slice(2)] = value;
    index += 1;
  }
  for (const required of ["project-root", "inventory", "output"]) {
    if (!args[required]) throw new Error(`Missing required argument: --${required}`);
  }
  return args;
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const projectRoot = path.resolve(args["project-root"]);
  const inventoryPath = assertPathWithin(projectRoot, args.inventory);
  const outputPath = assertPathWithin(projectRoot, args.output);
  const basePath = path.join(projectRoot, ".ua", "knowledge-graph.json");
  const baseGraph = JSON.parse(fs.readFileSync(basePath, "utf8"));
  const inventory = JSON.parse(fs.readFileSync(inventoryPath, "utf8"));
  const graph = buildFormatGraph({ projectRoot, baseGraph, inventory });
  atomicWriteJson(outputPath, graph);
  return graph;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const graph = runCli();
    process.stdout.write(`Generated ${graph.nodes.length} nodes and ${graph.edges.length} edges\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

export const __test = Object.freeze({
  collectResourceEntries,
  collectResourceTypes,
  resourceTypeFromValue,
  scenarioPathFor,
  sourceHasResourceType,
  resourceTypeNodeId,
  stableJson,
});
