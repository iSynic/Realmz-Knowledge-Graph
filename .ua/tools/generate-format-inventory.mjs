import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

import {
  CONTRACT_VERSION,
  GENERATOR_VERSION,
  atomicWriteJson,
  normalizeRelativePath,
  sha256Bytes,
  stableJson,
} from "./format-contract.mjs";

const SCAN_RESULT_RELATIVE_PATH = ".ua/intermediate/scan-result.json";
const BASE_GRAPH_RELATIVE_PATH = ".ua/knowledge-graph.json";
const BRIDGE_RELATIVE_PATH = ".ua/tools/providence-bridge";
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

const CLASSIFICATIONS = new Set([
  "verified-wrapper",
  "verified-raw-resource-fork",
  "semantic-scenario-file",
  "scenario-support-file",
  "name-matched-candidate",
  "unsupported",
  "malformed",
]);

const SAFE_DIAGNOSTIC_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function fail(message) {
  throw new Error(message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asSignedInteger(value) {
  return Number.isInteger(value) && value >= -32768 && value <= 32767 ? value : null;
}

function safeCode(value, fallback = "bridge-diagnostic") {
  if (typeof value !== "string") return fallback;
  const code = value.trim();
  return SAFE_DIAGNOSTIC_RE.test(code) ? code : fallback;
}

function safeText(value, fallback = null) {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  if (!text || text.length > 160 || /(?:data:|base64|decoded|payload|resource\s+name)/i.test(text)) {
    return fallback;
  }
  return text;
}

function uniqueSorted(values) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function safeDiagnostics(value) {
  const values = Array.isArray(value) ? value : value == null ? [] : [value];
  const codes = values.map((entry) => {
    if (typeof entry === "string") return safeCode(entry);
    if (isObject(entry)) return safeCode(entry.code ?? entry.kind ?? entry.type);
    return "bridge-diagnostic";
  });
  return uniqueSorted(codes);
}

function normalizeBridgePath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = normalizeRelativePath(value.trim());
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return null;
  if (normalized.split("/").some((segment) => segment === ".." || segment === "")) return null;
  return normalized;
}

function safeHash(value) {
  return typeof value === "string" && SHA256_RE.test(value.toLowerCase())
    ? value.toLowerCase()
    : null;
}

function resourceTypeInfo(value) {
  if (typeof value !== "string") return null;
  const bytes = Buffer.from(value, "latin1");
  if (bytes.length !== 4) return null;
  return { resourceType: value, resourceTypeHex: bytes.toString("hex") };
}

function resourceTypeFromEntry(entry) {
  const direct = resourceTypeInfo(entry?.resourceType ?? entry?.type);
  if (direct) return direct;
  if (typeof entry?.resourceTypeHex === "string" && /^[0-9a-f]{8}$/i.test(entry.resourceTypeHex)) {
    const bytes = Buffer.from(entry.resourceTypeHex, "hex");
    return { resourceType: bytes.toString("latin1"), resourceTypeHex: entry.resourceTypeHex.toLowerCase() };
  }
  return null;
}

function sanitizeResourceEntry(entry) {
  if (!isObject(entry)) return null;
  const type = resourceTypeFromEntry(entry);
  const id = asSignedInteger(entry.id ?? entry.resourceId ?? entry.resource_id);
  if (!type || id === null) return null;

  const output = {
    resourceType: type.resourceType,
    resourceTypeHex: type.resourceTypeHex,
    id,
  };
  const length = asSafeInteger(entry.length ?? entry.dataLength ?? entry.sizeBytes);
  const sha256 = safeHash(entry.sha256 ?? entry.dataSha256 ?? entry.payloadSha256);
  const previewStatus = safeText(entry.previewStatus ?? entry.preview?.status ?? entry.status, null);
  const diagnostics = safeDiagnostics([
    ...(Array.isArray(entry.diagnostics) ? entry.diagnostics : entry.diagnostics ? [entry.diagnostics] : []),
    ...(Array.isArray(entry.previewDiagnostics) ? entry.previewDiagnostics : entry.previewDiagnostics ? [entry.previewDiagnostics] : []),
    ...(Array.isArray(entry.preview?.diagnostics) ? entry.preview.diagnostics : entry.preview?.diagnostics ? [entry.preview.diagnostics] : []),
  ]);
  if (length !== null) output.length = length;
  if (sha256 !== null) output.sha256 = sha256;
  if (previewStatus !== null) output.previewStatus = previewStatus;
  if (diagnostics.length > 0) output.diagnostics = diagnostics;
  return output;
}

function sanitizeResourceFork(value) {
  if (!isObject(value)) return null;
  const entriesSource = Array.isArray(value.entries)
    ? value.entries
    : Array.isArray(value.resources)
      ? value.resources
      : [];
  const entries = entriesSource.map(sanitizeResourceEntry).filter(Boolean);
  entries.sort((left, right) => {
    const typeCompare = left.resourceTypeHex.localeCompare(right.resourceTypeHex);
    return typeCompare || left.id - right.id;
  });

  const output = {};
  const format = safeText(value.format ?? value.kind ?? value.containerFormat, null);
  if (format !== null) output.format = format;
  const valid = value.valid ?? value.validated;
  if (typeof valid === "boolean") output.valid = valid;
  if (valid === true) output.status = "validated";
  for (const [outputKey, ...inputKeys] of [
    ["dataOffset", "dataOffset"],
    ["mapOffset", "mapOffset"],
    ["dataLength", "dataLength", "dataSize"],
    ["mapLength", "mapLength", "mapSize"],
  ]) {
    const number = asSafeInteger(inputKeys.map((key) => value[key]).find((candidate) => candidate !== undefined));
    if (number !== null) output[outputKey] = number;
  }
  if (entries.length > 0 || Array.isArray(value.entries) || Array.isArray(value.resources)) {
    output.entries = entries;
    output.entryCount = entries.length;
  } else {
    const entryCount = asSafeInteger(value.entryCount ?? value.resourceCount);
    if (entryCount !== null) output.entryCount = entryCount;
  }

  const typeCounts = new Map();
  for (const entry of entries) {
    typeCounts.set(entry.resourceTypeHex, (typeCounts.get(entry.resourceTypeHex) ?? 0) + 1);
  }
  if (typeCounts.size > 0) {
    output.resourceTypes = [...typeCounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([resourceTypeHex, count]) => ({ resourceTypeHex, count }));
  }
  const diagnostics = safeDiagnostics(value.diagnostics);
  if (diagnostics.length > 0) output.diagnostics = diagnostics;
  return Object.keys(output).length > 0 ? output : null;
}

function sanitizeWrapper(value) {
  if (!isObject(value)) return null;
  const output = {};
  const kind = safeText(value.kind ?? value.format ?? value.containerFormat, null);
  if (kind !== null) output.kind = kind;
  if (typeof value.valid === "boolean") output.valid = value.valid;
  const entryId = asSafeInteger(value.entryId ?? value.resourceForkEntryId);
  if (entryId !== null) output.entryId = entryId;
  for (const [outputKey, ...inputKeys] of [
    ["offset", "offset", "resourceForkOffset"],
    ["length", "length", "resourceForkLength"],
  ]) {
    const number = asSafeInteger(inputKeys.map((key) => value[key]).find((candidate) => candidate !== undefined));
    if (number !== null) output[outputKey] = number;
  }
  const diagnostics = safeDiagnostics(value.diagnostics);
  if (diagnostics.length > 0) output.diagnostics = diagnostics;
  return Object.keys(output).length > 0 ? output : null;
}

function sanitizeCountMap(value) {
  if (!isObject(value)) return null;
  const output = {};
  for (const key of Object.keys(value).sort()) {
    const count = asSafeInteger(value[key]);
    if (count !== null && /^[A-Za-z0-9_.-]{1,80}$/.test(key)) output[key] = count;
  }
  return Object.keys(output).length > 0 ? output : null;
}

function sanitizeNative(value) {
  if (!isObject(value)) return null;
  const output = {};
  for (const [outputKey, ...inputKeys] of [
    ["parser", "parser", "parserName"],
    ["family", "family", "parserFamily", "dataFamily"],
    ["status", "status", "parserStatus"],
    ["classification", "classification"],
  ]) {
    const text = safeText(inputKeys.map((key) => value[key]).find((candidate) => candidate !== undefined), null);
    if (text !== null) output[outputKey] = text;
  }
  for (const key of ["valid", "parsed", "candidate", "scenarioSupport", "nameMatchedCandidate"]) {
    if (typeof value[key] === "boolean") output[key] = value[key];
  }
  for (const [outputKey, ...inputKeys] of [
    ["recordCount", "recordCount", "recordsParsed", "count"],
    ["recordSizeBytes", "recordSizeBytes", "recordSize"],
    ["recordBytes", "recordBytes", "parsedBytes"],
    ["remainderBytes", "remainderBytes", "trailingBytes"],
  ]) {
    const number = asSafeInteger(inputKeys.map((key) => value[key]).find((candidate) => candidate !== undefined));
    if (number !== null) output[outputKey] = number;
  }
  const geometry = isObject(value.recordGeometry) ? value.recordGeometry : value.geometry;
  if (isObject(geometry)) {
    const safeGeometry = {};
    for (const key of ["recordCount", "recordSizeBytes", "totalBytes", "remainderBytes"]) {
      const number = asSafeInteger(geometry[key]);
      if (number !== null) safeGeometry[key] = number;
    }
    if (Object.keys(safeGeometry).length > 0) output.recordGeometry = safeGeometry;
  }
  const aggregateCounts = sanitizeCountMap(value.aggregateCounts ?? value.counts);
  if (aggregateCounts) output.aggregateCounts = aggregateCounts;
  const families = Array.isArray(value.families)
    ? uniqueSorted(value.families.map((family) => safeText(family, null)).filter(Boolean))
    : [];
  if (families.length > 0) output.families = families;
  const diagnostics = safeDiagnostics(value.diagnostics);
  if (diagnostics.length > 0) output.diagnostics = diagnostics;
  return Object.keys(output).length > 0 ? output : null;
}

function resultRows(bridgeOutput) {
  if (Array.isArray(bridgeOutput)) return bridgeOutput;
  if (!isObject(bridgeOutput)) return [];
  for (const key of ["files", "fileResults", "results", "records"]) {
    if (Array.isArray(bridgeOutput[key])) return bridgeOutput[key];
  }
  return [];
}

function rowPath(row) {
  return normalizeBridgePath(row?.path ?? row?.relativePath ?? row?.filePath ?? row?.file);
}

function mergeValues(left, right) {
  if (left === undefined || left === null) return right;
  if (right === undefined || right === null) return left;
  if (Array.isArray(left) && Array.isArray(right)) {
    const combined = [...left, ...right];
    return [...new Map(combined.map((value) => [stableJson(value), value])).values()];
  }
  if (isObject(left) && isObject(right)) {
    const output = { ...left };
    for (const key of Object.keys(right).sort()) output[key] = mergeValues(output[key], right[key]);
    return output;
  }
  return left;
}

export function mergeBridgeResults(scannedFiles, bridgeOutput) {
  const allowed = new Set(scannedFiles.map((file) => file.path));
  const grouped = new Map();
  for (const row of resultRows(bridgeOutput)) {
    const pathValue = rowPath(row);
    if (!pathValue || !allowed.has(pathValue)) continue;
    grouped.set(pathValue, mergeValues(grouped.get(pathValue), row));
  }
  return grouped;
}

function scenarioDirectory(relativePath) {
  const match = /^base\/Realmz\/Scenarios\/([^/]+)\/(.+)$/.exec(relativePath);
  return match ? match[1] : null;
}

function normalizedWrapperKind(wrapper) {
  const kind = String(wrapper?.kind ?? wrapper?.format ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (kind.includes("applesingle")) return "apple-single";
  if (kind.includes("appledouble")) return "apple-double";
  return null;
}

function parserSucceeded(native) {
  if (!native) return false;
  if (native.valid === true || native.parsed === true) return true;
  const status = String(native.status ?? "").toLowerCase();
  return ["parsed", "success", "valid", "ok", "validated"].includes(status);
}

export function classifyFile(relativePath, raw, wrapper, resourceFork, native) {
  const scenario = scenarioDirectory(relativePath);
  const direct = raw?.classification;
  const wrapperKind = normalizedWrapperKind(wrapper);
  if (wrapperKind && wrapper?.valid !== false && resourceFork) return "verified-wrapper";
  if (direct === "verified-wrapper" && wrapperKind) return "verified-wrapper";
  const forkFormat = String(resourceFork?.format ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (resourceFork?.valid === true && (forkFormat.includes("rawresourcefork") || forkFormat === "resourcefork" || !wrapperKind)) {
    return "verified-raw-resource-fork";
  }
  if (direct === "verified-raw-resource-fork" && resourceFork?.valid === true) return direct;
  if (direct === "semantic-scenario-file" && scenario) return direct;
  if (direct === "scenario-support-file" && scenario) return direct;
  if (direct === "name-matched-candidate" && !scenario) return direct;
  const nativeClassification = native?.classification;
  if (nativeClassification === "semantic-scenario-file" && scenario) return nativeClassification;
  if (nativeClassification === "scenario-support-file" && scenario) return nativeClassification;
  if (nativeClassification === "name-matched-candidate" && !scenario) return nativeClassification;
  if (scenario && native?.scenarioSupport === true) return "scenario-support-file";
  if (scenario && parserSucceeded(native) && native?.scenarioSupport !== true && native?.candidate !== true) {
    return "semantic-scenario-file";
  }
  if (!scenario && (native?.nameMatchedCandidate === true || native?.candidate === true)) {
    return "name-matched-candidate";
  }
  if (direct === "malformed") return direct;
  if (direct === "unsupported") return direct;
  const diagnostics = [...safeDiagnostics(raw?.diagnostics), ...safeDiagnostics(native?.diagnostics)];
  if (diagnostics.some((code) => /malformed|truncated|bounds|invalid/i.test(code))) return "malformed";
  return "unsupported";
}

function sanitizeRecord(relativePath, file, raw) {
  const wrapper = sanitizeWrapper(raw?.wrapper ?? raw?.container ?? raw?.appleSingle ?? raw?.appleDouble);
  const resourceFork = sanitizeResourceFork(raw?.resourceFork ?? raw?.resource_fork ?? raw?.resources);
  const native = sanitizeNative(raw?.native ?? raw?.realmz ?? raw?.parserResult);
  const classification = classifyFile(relativePath, raw, wrapper, resourceFork, native);
  const parserStatus = safeText(
    raw?.parserStatus ?? native?.status ?? resourceFork?.status,
    classification === "unsupported" ? "unsupported" : classification === "malformed" ? "malformed" : "unparsed",
  );
  const diagnostics = safeDiagnostics([
    ...(Array.isArray(raw?.diagnostics) ? raw.diagnostics : raw?.diagnostics ? [raw.diagnostics] : []),
    ...(wrapper?.diagnostics ?? []),
    ...(resourceFork?.diagnostics ?? []),
    ...(native?.diagnostics ?? []),
  ]);
  const record = {
    path: relativePath,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
    classification,
    confidence: classification === "verified-wrapper" || classification === "verified-raw-resource-fork"
      ? "verified"
      : classification === "semantic-scenario-file" || classification === "scenario-support-file"
        ? "semantic"
        : classification === "name-matched-candidate"
          ? "candidate"
          : classification,
    parserStatus,
    wrapper,
    resourceFork,
    native,
    diagnostics,
  };
  assertPrivacySafe(record);
  return record;
}

export function assertPrivacySafe(value) {
  const forbiddenKey = /^(?:payload|data|raw|decoded|resourceName|name|value|semanticValue|semanticValues|bytes|base64|dataUrl|previewData)$/i;
  const visit = (item, key = "") => {
    if (forbiddenKey.test(key) || /base64|dataurl|resource[_ -]?name|decoded/i.test(key)) {
      fail(`Privacy-unsafe field in inventory: ${key}`);
    }
    if (typeof item === "string" && /data:|base64,/i.test(item)) fail("Privacy-unsafe string in inventory");
    if (Array.isArray(item)) return item.forEach((entry) => visit(entry, key));
    if (isObject(item)) return Object.entries(item).forEach(([childKey, childValue]) => visit(childValue, childKey));
  };
  visit(value);
  return value;
}

export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    const match = /^(--project-root|--providence-root|--output)=(.*)$/.exec(argument);
    if (match) {
      options[match[1].slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = match[2];
      continue;
    }
    if (["--project-root", "--providence-root", "--output"].includes(argument)) {
      const value = argv[++index];
      if (!value || value.startsWith("--")) fail(`${argument} requires a value`);
      options[argument.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
      continue;
    }
    fail(`Unknown argument: ${argument}`);
  }
  for (const key of ["projectRoot", "providenceRoot", "output"]) {
    if (!options[key]) fail(`Missing required argument: --${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
  }
  return options;
}

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    fail(`Unable to read ${label} at ${filePath}: ${error.message}`);
  }
}

function checkedFilePath(projectRoot, relativePath) {
  if (typeof relativePath !== "string" || !relativePath.trim()) fail("Scan inventory contains an empty path");
  const normalized = normalizeRelativePath(relativePath.trim());
  if (normalized.split("/").some((segment) => segment === ".." || segment === "")) {
    fail(`Scan inventory path is unsafe: ${relativePath}`);
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) fail(`Scan inventory path is absolute: ${relativePath}`);
  const candidate = path.resolve(projectRoot, ...normalized.split("/"));
  const rootReal = fs.realpathSync(projectRoot);
  const candidateReal = fs.realpathSync(candidate);
  const relative = path.relative(rootReal, candidateReal);
  if (relative.startsWith("..") || path.isAbsolute(relative)) fail(`Scan inventory path escapes project root: ${relativePath}`);
  const stat = fs.statSync(candidateReal);
  if (!stat.isFile()) fail(`Scan inventory path is not a file: ${relativePath}`);
  return { normalized, absolute: candidateReal, stat };
}

export function collectScannedFiles(projectRoot, scanResult) {
  if (!isObject(scanResult) || !Array.isArray(scanResult.files)) fail("Scan result must contain a files array");
  if (scanResult.totalFiles !== undefined && scanResult.totalFiles !== scanResult.files.length) {
    fail(`Scan result totalFiles does not match files length: ${scanResult.totalFiles} != ${scanResult.files.length}`);
  }
  const seen = new Set();
  const files = [];
  for (const scanned of scanResult.files) {
    const checked = checkedFilePath(projectRoot, scanned?.path);
    if (seen.has(checked.normalized)) fail(`Scan inventory contains duplicate path: ${checked.normalized}`);
    seen.add(checked.normalized);
    files.push({
      path: checked.normalized,
      absolutePath: checked.absolute,
      sizeBytes: checked.stat.size,
      sha256: sha256File(checked.absolute),
      language: typeof scanned.language === "string" ? scanned.language : null,
      fileCategory: typeof scanned.fileCategory === "string" ? scanned.fileCategory : null,
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return files;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function runGitCommit(root, runner = spawnSync) {
  const result = runner("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0) fail(`Unable to read git commit for ${root}: ${(result.stderr || result.stdout || "git failed").trim()}`);
  const commit = result.stdout.trim();
  if (!COMMIT_RE.test(commit)) fail(`Invalid git commit for ${root}: ${commit}`);
  return commit;
}

export function invokeRustBridge({ projectRoot, providenceRoot, scannedFiles, bridgeRoot, spawn = spawnSync }) {
  const resolvedBridgeRoot = path.resolve(bridgeRoot ?? path.join(projectRoot, BRIDGE_RELATIVE_PATH));
  const manifestPath = path.join(resolvedBridgeRoot, "Cargo.toml");
  if (!fs.existsSync(manifestPath)) fail(`Rust bridge manifest does not exist: ${manifestPath}`);
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "realmz-format-inventory-"));
  const inputPath = path.join(temporaryRoot, "bridge-input.json");
  const input = {
    projectRoot: path.resolve(projectRoot),
    providenceRoot: path.resolve(providenceRoot),
    files: scannedFiles.map((file) => file.path),
  };
  fs.writeFileSync(inputPath, stableJson(input), "utf8");
  try {
    const result = spawn("cargo", ["run", "--quiet", "--manifest-path", manifestPath, "--", "--input", inputPath], {
      cwd: resolvedBridgeRoot,
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
    });
    if (result.error) fail(`Unable to invoke Rust bridge: ${result.error.message}`);
    if (result.status !== 0) fail(`Rust bridge failed: ${(result.stderr || result.stdout || "unknown bridge failure").trim()}`);
    try {
      return JSON.parse(result.stdout);
    } catch (error) {
      fail(`Rust bridge returned invalid JSON: ${error.message}`);
    }
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function summaryFor(records) {
  const resourceTypes = new Set();
  let resourceEntries = 0;
  for (const record of records) {
    for (const entry of record.resourceFork?.entries ?? []) {
      resourceEntries += 1;
      resourceTypes.add(entry.resourceTypeHex);
    }
  }
  return {
    scannedFiles: records.length,
    appleSingleFiles: records.filter((record) => normalizedWrapperKind(record.wrapper) === "apple-single").length,
    appleDoubleFiles: records.filter((record) => normalizedWrapperKind(record.wrapper) === "apple-double").length,
    rawResourceForks: records.filter((record) => record.classification === "verified-raw-resource-fork").length,
    resourceEntries,
    resourceTypes: resourceTypes.size,
    semanticScenarioFiles: records.filter((record) => record.classification === "semantic-scenario-file").length,
    scenarioSupportFiles: records.filter((record) => record.classification === "scenario-support-file").length,
    nameMatchedCandidates: records.filter((record) => record.classification === "name-matched-candidate").length,
  };
}

export function buildInventory({ projectRoot, providenceRoot, output, bridgeOutput, bridgeRoot, spawn = spawnSync }) {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const resolvedProvidenceRoot = path.resolve(providenceRoot);
  const scanPath = path.join(resolvedProjectRoot, SCAN_RESULT_RELATIVE_PATH);
  const baseGraphPath = path.join(resolvedProjectRoot, BASE_GRAPH_RELATIVE_PATH);
  const scanBytes = fs.readFileSync(scanPath);
  const scanResult = JSON.parse(scanBytes.toString("utf8"));
  const baseGraph = readJson(baseGraphPath, "base knowledge graph");
  const generatedAt = baseGraph?.project?.analyzedAt;
  if (typeof generatedAt !== "string" || !generatedAt) fail("Base knowledge graph project.analyzedAt is missing");
  const scannedFiles = collectScannedFiles(resolvedProjectRoot, scanResult);
  const realmzCommit = runGitCommit(resolvedProjectRoot, spawn);
  const providenceCommit = runGitCommit(resolvedProvidenceRoot, spawn);
  const rawBridgeOutput = bridgeOutput ?? invokeRustBridge({
    projectRoot: resolvedProjectRoot,
    providenceRoot: resolvedProvidenceRoot,
    scannedFiles,
    bridgeRoot,
    spawn,
  });
  const bridgeByPath = mergeBridgeResults(scannedFiles, rawBridgeOutput);
  const records = scannedFiles.map((file) => sanitizeRecord(file.path, file, bridgeByPath.get(file.path) ?? {}));
  const inventory = {
    schemaVersion: CONTRACT_VERSION,
    generatorVersion: GENERATOR_VERSION,
    generatedAt,
    source: {
      realmzRoot: resolvedProjectRoot,
      realmzCommit,
      providenceRoot: resolvedProvidenceRoot,
      providenceCommit,
      scanResultSha256: sha256Bytes(scanBytes),
    },
    summary: summaryFor(records),
    files: records,
  };
  assertPrivacySafe(inventory);
  if (output) atomicWriteJson(path.resolve(output), inventory);
  return inventory;
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: node generate-format-inventory.mjs --project-root <root> --providence-root <root> --output <json>");
    return 0;
  }
  buildInventory(options);
  return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
