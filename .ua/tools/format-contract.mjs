import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CONTRACT_VERSION = 1;
export const GENERATOR_VERSION = "1.0.0";
export const LOCKED_REALMZ_COMMIT = "4089d550ab606172bac850ac055677c36c6ff547";
export const BASELINE = Object.freeze({
  scannedFiles: 888,
  appleSingleFiles: 0,
  appleDoubleFiles: 0,
  rawResourceForks: 51,
  resourceEntries: 6341,
  resourceTypes: 61,
  semanticScenarioFiles: 464,
  scenarioSupportFiles: 16,
  nameMatchedCandidates: 7,
  providenceScenarioForkFiles: 28,
  providenceScenarioEntries: 3303,
});

export const ALLOWED_NODE_TYPES = new Set([
  "file", "function", "class", "module", "concept", "config", "document",
  "service", "table", "endpoint", "pipeline", "schema", "resource",
]);

export const ALLOWED_EDGE_TYPES = new Set([
  "imports", "exports", "contains", "inherits", "implements", "calls",
  "subscribes", "publishes", "middleware", "reads_from", "writes_to",
  "transforms", "validates", "depends_on", "tested_by", "configures",
  "related", "similar_to", "deploys", "serves", "provisions", "triggers",
  "migrates", "documents", "routes", "defines_schema",
]);

export const PREVIEW_RESOURCE_TYPES = new Set([
  "PICT", "cicn", "snd ", "TEXT", "STR#", "styl", "vers",
]);

export function normalizeRelativePath(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function sha256Bytes(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function sha256File(filePath) {
  return sha256Bytes(fs.readFileSync(filePath));
}

export function stablePathId(relativePath) {
  return sha256Bytes(normalizeRelativePath(relativePath).toLowerCase()).slice(0, 16);
}

export function resourceTypeHex(resourceType) {
  const bytes = Buffer.from(resourceType, "latin1");
  if (bytes.length !== 4) throw new Error(`Resource type must be exactly four bytes: ${resourceType}`);
  return bytes.toString("hex");
}

export function stableJson(value) {
  const seen = new WeakSet();
  const normalize = (item) => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") {
      if (seen.has(item)) throw new Error("Cannot serialize a cyclic object");
      seen.add(item);
      const output = {};
      for (const key of Object.keys(item).sort()) output[key] = normalize(item[key]);
      seen.delete(item);
      return output;
    }
    return item;
  };
  return `${JSON.stringify(normalize(value), null, 2)}\n`;
}

export function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, stableJson(value), "utf8");
  fs.renameSync(temporary, filePath);
}

export function assertPathWithin(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes project root: ${candidate}`);
  }
  return resolved;
}
