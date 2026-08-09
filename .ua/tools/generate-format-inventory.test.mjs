import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertPrivacySafe,
  buildInventory,
  collectScannedFiles,
  invokeRustBridge,
  mergeBridgeResults,
  parseArgs,
} from "./generate-format-inventory.mjs";

const COMMIT = "4089d550ab606172bac850ac055677c36c6ff547";
const ENTRY_HASH = "a".repeat(64);

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "realmz-inventory-test-"));
  const providenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "providence-inventory-test-"));
  const files = [
    "base/Realmz/Scenarios/Trial/Scenario",
    "base/Realmz/Scenarios/Trial/Data BD",
    "base/Realmz/Data Files/Data ID",
    "base/Realmz/Data Files/Portraits.rsrc",
    "README.md",
  ];
  for (const relativePath of files) {
    const absolutePath = path.join(root, ...relativePath.split("/"));
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, relativePath, "utf8");
  }
  fs.mkdirSync(path.join(root, ".ua", "intermediate"), { recursive: true });
  fs.writeFileSync(path.join(root, ".ua", "intermediate", "scan-result.json"), JSON.stringify({
    totalFiles: files.length,
    files: files.map((filePath) => ({ path: filePath, language: "unknown", fileCategory: "code" })),
  }), "utf8");
  fs.mkdirSync(path.join(root, ".ua"), { recursive: true });
  fs.writeFileSync(path.join(root, ".ua", "knowledge-graph.json"), JSON.stringify({
    project: { analyzedAt: "2026-08-09T07:16:15.473Z" },
  }), "utf8");
  return { root, providenceRoot, files };
}

function gitRunner() {
  return (_command, args) => {
    if (args[0] !== "-C") throw new Error("unexpected command");
    return { status: 0, stdout: `${COMMIT}\n`, stderr: "" };
  };
}

function bridgeOutput() {
  return {
    files: [
      {
        path: "base/Realmz/Scenarios/Trial/Scenario",
        native: {
          parser: "scenario-shell",
          family: "scenario",
          valid: true,
          recordCount: 1,
          recordGeometry: { recordCount: 1, recordSizeBytes: 128, totalBytes: 128 },
          diagnostics: [{ code: "parsed" }],
          semanticValue: "must-not-leak",
        },
      },
      {
        path: "base/Realmz/Scenarios/Trial/Data BD",
        native: {
          parser: "battle-data",
          family: "data-bd",
          status: "parsed",
          scenarioSupport: true,
          recordCount: 2,
        },
      },
      {
        path: "base/Realmz/Data Files/Data ID",
        native: {
          parser: "data-id",
          family: "data-id",
          candidate: true,
          nameMatchedCandidate: true,
        },
      },
      {
        path: "base/Realmz/Data Files/Portraits.rsrc",
        resourceFork: {
          format: "raw-resource-fork",
          validated: true,
          entries: [{
            resourceType: "snd ",
            id: -1,
            length: 3,
            sha256: ENTRY_HASH,
            preview: {
              status: "playable",
              diagnostics: [{ code: "preview-ready" }],
            },
            data: "raw bytes must not leak",
            name: "private resource name",
          }],
        },
      },
    ],
  };
}

test("parseArgs accepts the required CLI and rejects unknown flags", () => {
  assert.deepEqual(parseArgs([
    "--project-root", "F:/Realmz Knowledge Graph",
    "--providence-root=F:/Realmz - Providence",
    "--output", "out.json",
  ]), {
    projectRoot: "F:/Realmz Knowledge Graph",
    providenceRoot: "F:/Realmz - Providence",
    output: "out.json",
  });
  assert.throws(() => parseArgs(["--project-root", "root", "--bad", "x"]), /Unknown argument/);
  assert.deepEqual(parseArgs(["--help"]), { help: true });
});

test("collectScannedFiles rejects traversal and missing files", () => {
  const { root } = makeRoot();
  assert.throws(() => collectScannedFiles(root, {
    totalFiles: 1,
    files: [{ path: "../outside" }],
  }), /unsafe/);
  assert.throws(() => collectScannedFiles(root, {
    totalFiles: 1,
    files: [{ path: "missing.bin" }],
  }), /ENOENT|no such file|cannot find/i);
});

test("mergeBridgeResults produces one deterministic merged row per scanned path", () => {
  const scannedFiles = [{ path: "file-a" }, { path: "file-b" }];
  const merged = mergeBridgeResults(scannedFiles, {
    files: [
      { path: "file-a", native: { parser: "a" }, diagnostics: ["first"] },
      { path: "file-a", native: { family: "family-a" }, diagnostics: ["second"] },
      { path: "outside-file", native: { parser: "ignored" } },
    ],
  });
  assert.equal(merged.size, 1);
  assert.deepEqual(merged.get("file-a"), {
    path: "file-a",
    native: { parser: "a", family: "family-a" },
    diagnostics: ["first", "second"],
  });
});

test("buildInventory distinguishes scenario files from outside candidates and preserves privacy", () => {
  const { root, providenceRoot, files } = makeRoot();
  const output = path.join(root, ".ua", "realmz-format-inventory.json");
  const inventory = buildInventory({
    projectRoot: root,
    providenceRoot,
    output,
    bridgeOutput: bridgeOutput(),
    spawn: gitRunner(),
  });
  assert.equal(inventory.generatedAt, "2026-08-09T07:16:15.473Z");
  assert.deepEqual(inventory.summary, {
    scannedFiles: files.length,
    appleSingleFiles: 0,
    appleDoubleFiles: 0,
    rawResourceForks: 1,
    resourceEntries: 1,
    resourceTypes: 1,
    semanticScenarioFiles: 1,
    scenarioSupportFiles: 1,
    nameMatchedCandidates: 1,
  });
  assert.equal(inventory.source.realmzCommit, COMMIT);
  assert.equal(inventory.source.providenceCommit, COMMIT);
  assert.equal(inventory.files.length, files.length);
  assert.equal(inventory.files.find((file) => file.path.endsWith("Scenario")).classification, "semantic-scenario-file");
  assert.equal(inventory.files.find((file) => file.path.endsWith("Data ID")).classification, "name-matched-candidate");
  assert.equal(inventory.files.find((file) => file.path.endsWith("Portraits.rsrc")).resourceFork.entries[0].previewStatus, "playable");
  const serialized = fs.readFileSync(output, "utf8");
  assert.equal(JSON.parse(serialized).files.length, files.length);
  assert.doesNotMatch(serialized, /must-not-leak|private resource name|raw bytes must not leak|base64|data:/i);
});

test("buildInventory is deterministic for the same source and bridge output", () => {
  const { root, providenceRoot } = makeRoot();
  const first = buildInventory({ projectRoot: root, providenceRoot, bridgeOutput: bridgeOutput(), spawn: gitRunner() });
  const second = buildInventory({ projectRoot: root, providenceRoot, bridgeOutput: bridgeOutput(), spawn: gitRunner() });
  assert.deepEqual(second, first);
});

test("invokeRustBridge uses cargo run with a temporary input manifest", () => {
  const { root, providenceRoot } = makeRoot();
  const bridgeRoot = path.join(root, ".ua", "tools", "providence-bridge");
  fs.mkdirSync(bridgeRoot, { recursive: true });
  fs.writeFileSync(path.join(bridgeRoot, "Cargo.toml"), "[package]\nname = 'test-bridge'\nversion = '0.0.0'\nedition = '2021'\n", "utf8");
  let captured;
  const result = invokeRustBridge({
    projectRoot: root,
    providenceRoot,
    bridgeRoot,
    scannedFiles: [{ path: "README.md" }],
    spawn: (_command, args, options) => {
      captured = { args, options };
      return { status: 0, stdout: JSON.stringify({ files: [] }), stderr: "" };
    },
  });
  assert.deepEqual(result, { files: [] });
  assert.equal(captured.args[0], "run");
  assert.equal(captured.args[1], "--quiet");
  assert.equal(captured.args[2], "--manifest-path");
  assert.equal(captured.args[4], "--");
  assert.equal(captured.args[5], "--input");
  assert.match(captured.args[6], /realmz-format-inventory/);
  assert.equal(fs.existsSync(captured.args[6]), false);
});

test("assertPrivacySafe rejects payload-like fields", () => {
  assert.throws(() => assertPrivacySafe({ payload: "bytes" }), /Privacy-unsafe/);
  assert.throws(() => assertPrivacySafe({ nested: { dataUrl: "data:text/plain;base64,AA==" } }), /Privacy-unsafe/);
});
