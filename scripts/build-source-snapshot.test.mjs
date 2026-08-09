import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSourceSnapshot,
  detectLanguage,
  encodeSourceUrl,
  isEligibleSourcePath,
  normalizeGraphPath,
} from "./build-source-snapshot.mjs";

test("normalizes only safe graph-relative paths", () => {
  assert.equal(normalizeGraphPath("src/realmz_orig/prototypes.h"), "src/realmz_orig/prototypes.h");
  assert.equal(normalizeGraphPath("src\\EventManager.cpp"), "src/EventManager.cpp");
  assert.equal(normalizeGraphPath("../secret.txt"), null);
  assert.equal(normalizeGraphPath("src/../secret.txt"), null);
  assert.equal(normalizeGraphPath("C:/secret.txt"), null);
});

test("limits publication to source and known textual project files", () => {
  assert.equal(isEligibleSourcePath("src/realmz_orig/prototypes.h"), true);
  assert.equal(isEligibleSourcePath("scripts/extract_mac_metadata.py"), true);
  assert.equal(isEligibleSourcePath("CMakeLists.txt"), true);
  assert.equal(isEligibleSourcePath("base/Realmz/Scenarios/Data A"), false);
  assert.equal(isEligibleSourcePath("resources/realmz.rsrc"), false);
  assert.equal(isEligibleSourcePath("vendored/SDL/src/main.c"), false);
  assert.equal(detectLanguage("src/example.hpp"), "cpp");
  assert.equal(encodeSourceUrl("src/a file.h"), "source/src/a%20file.h");
});

test("builds a deterministic, commit-locked, metadata-only source snapshot", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "realmz-source-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const realmzRoot = path.join(root, "realmz");
  const outputRoot = path.join(root, "site");
  await mkdir(path.join(realmzRoot, "src"), { recursive: true });
  await mkdir(path.join(realmzRoot, "base"), { recursive: true });
  await writeFile(path.join(realmzRoot, "src", "prototypes.h"), Buffer.from("one\r\ntwo\r\n"));
  await writeFile(path.join(realmzRoot, "src", "binary.dat"), Buffer.from([1, 0, 2]));
  await writeFile(path.join(realmzRoot, "base", "secret.txt"), "do not publish\n");
  execFileSync("git", ["init"], { cwd: realmzRoot });
  execFileSync("git", ["config", "user.name", "Source Test"], { cwd: realmzRoot });
  execFileSync("git", ["config", "user.email", "source-test@example.invalid"], { cwd: realmzRoot });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: realmzRoot });
  execFileSync("git", ["add", "."], { cwd: realmzRoot });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: realmzRoot });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: realmzRoot, encoding: "utf8" }).trim();
  const graphPath = path.join(root, "knowledge-graph.json");
  await writeFile(graphPath, JSON.stringify({
    project: { gitCommitHash: commit },
    nodes: [
      { filePath: "src/prototypes.h" },
      { filePath: "src/binary.dat" },
      { filePath: "base/secret.txt" },
      { filePath: "../outside.txt" },
    ],
  }));

  const first = await buildSourceSnapshot({ graphPath, realmzRoot, outputRoot });
  const firstManifest = await readFile(path.join(outputRoot, "source-manifest.json"));
  const source = await readFile(path.join(outputRoot, "source", "src", "prototypes.h"));
  assert.deepEqual(source, Buffer.from("one\r\ntwo\r\n"));
  assert.equal(first.manifest.fileCount, 1);
  assert.equal(first.manifest.files[0].lineCount, 3);
  assert.equal(first.manifest.files[0].sha256, createHash("sha256").update(source).digest("hex"));

  const second = await buildSourceSnapshot({ graphPath, realmzRoot, outputRoot });
  const secondManifest = await readFile(path.join(outputRoot, "source-manifest.json"));
  assert.deepEqual(secondManifest, firstManifest);
  assert.equal(second.manifestSha256, first.manifestSha256);
});
