import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_SOURCE_FILE_BYTES = 1024 * 1024;

const ROOT_FILES = new Set([
  ".editorconfig",
  ".gitignore",
  ".gitmodules",
  "CHANGELOG.md",
  "CMakeLists.txt",
  "CMakePresets.json",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
]);

const SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".ps1", ".py", ".sh", ".ts"]);

const LANGUAGE_BY_EXTENSION = {
  ".bash": "bash",
  ".c": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cs": "csharp",
  ".css": "css",
  ".go": "go",
  ".h": "c",
  ".hpp": "cpp",
  ".html": "markup",
  ".java": "java",
  ".js": "javascript",
  ".jsx": "jsx",
  ".json": "json",
  ".md": "markdown",
  ".mjs": "javascript",
  ".py": "python",
  ".rb": "ruby",
  ".rs": "rust",
  ".sh": "bash",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".txt": "text",
  ".yaml": "yaml",
  ".yml": "yaml",
};

function git(realmzRoot, args, options = {}) {
  const result = spawnSync("git", ["-C", realmzRoot, ...args], {
    encoding: options.encoding,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8")
      : result.stderr;
    throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  }
  return result.stdout;
}

export function normalizeGraphPath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return null;
  const withSlashes = value.replaceAll("\\", "/");
  if (withSlashes.startsWith("/") || /^[A-Za-z]:\//.test(withSlashes)) return null;
  const normalized = path.posix.normalize(withSlashes);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized !== withSlashes
  ) {
    return null;
  }
  return normalized;
}

export function isEligibleSourcePath(filePath) {
  if (ROOT_FILES.has(filePath)) return true;
  if (filePath === "bundle/Info.plist.in") return true;
  if (filePath.startsWith("src/")) return true;
  return filePath.startsWith("scripts/") && SCRIPT_EXTENSIONS.has(path.posix.extname(filePath));
}

export function detectLanguage(filePath) {
  return LANGUAGE_BY_EXTENSION[path.posix.extname(filePath).toLowerCase()] ?? "text";
}

export function encodeSourceUrl(filePath) {
  return `source/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function parseTreeEntries(raw) {
  return raw
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t");
      if (tab < 0) throw new Error(`Malformed git tree entry: ${record}`);
      const [mode, type, object] = record.slice(0, tab).split(" ");
      return { mode, type, object, path: record.slice(tab + 1) };
    });
}

export async function buildSourceSnapshot({ graphPath, realmzRoot, outputRoot }) {
  const graph = JSON.parse(await readFile(graphPath, "utf8"));
  const realmzCommit = graph?.project?.gitCommitHash;
  if (typeof realmzCommit !== "string" || !/^[0-9a-f]{40}$/.test(realmzCommit)) {
    throw new Error("The knowledge graph does not contain a valid project.gitCommitHash.");
  }

  const head = git(realmzRoot, ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (head !== realmzCommit) {
    throw new Error(`Realmz HEAD ${head} does not match graph commit ${realmzCommit}.`);
  }

  const graphPaths = new Set();
  for (const node of graph.nodes ?? []) {
    const normalized = normalizeGraphPath(node.filePath);
    if (normalized) graphPaths.add(normalized);
  }

  const tree = parseTreeEntries(
    git(realmzRoot, ["ls-tree", "-r", "-z", "--full-tree", realmzCommit]),
  );
  const candidates = tree
    .filter((entry) => entry.type === "blob")
    .filter((entry) => graphPaths.has(entry.path))
    .filter((entry) => isEligibleSourcePath(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path, "en"));

  const sourceRoot = path.resolve(outputRoot, "source");
  const resolvedOutputRoot = path.resolve(outputRoot);
  if (!sourceRoot.startsWith(`${resolvedOutputRoot}${path.sep}`)) {
    throw new Error("Source output must remain inside the declared output root.");
  }
  await rm(sourceRoot, { recursive: true, force: true });
  await mkdir(sourceRoot, { recursive: true });

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = [];
  let totalSizeBytes = 0;

  for (const entry of candidates) {
    const buffer = git(realmzRoot, ["cat-file", "blob", entry.object], {
      maxBuffer: MAX_SOURCE_FILE_BYTES + 1024,
    });
    if (buffer.byteLength > MAX_SOURCE_FILE_BYTES || buffer.includes(0)) continue;

    let content;
    try {
      content = decoder.decode(buffer);
    } catch {
      continue;
    }

    const destination = path.resolve(sourceRoot, ...entry.path.split("/"));
    if (!destination.startsWith(`${sourceRoot}${path.sep}`)) {
      throw new Error(`Refusing unsafe source path: ${entry.path}`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, buffer);

    files.push({
      path: entry.path,
      url: encodeSourceUrl(entry.path),
      language: detectLanguage(entry.path),
      sizeBytes: buffer.byteLength,
      lineCount: content.length === 0 ? 0 : content.split(/\r\n|\n|\r/).length,
      sha256: sha256(buffer),
    });
    totalSizeBytes += buffer.byteLength;
  }

  const manifest = {
    schemaVersion: 1,
    realmzCommit,
    sourceRepository: "https://github.com/Realmz-Castle/realmz",
    fileCount: files.length,
    totalSizeBytes,
    files,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(path.join(resolvedOutputRoot, "source-manifest.json"), manifestBytes);
  return { manifest, manifestSha256: sha256(manifestBytes) };
}

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new Error("Expected --graph, --realmz-root, and --output arguments.");
    }
    values[flag.slice(2)] = value;
  }
  for (const required of ["graph", "realmz-root", "output"]) {
    if (!values[required]) throw new Error(`Missing --${required}.`);
  }
  return values;
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const result = await buildSourceSnapshot({
    graphPath: path.resolve(args.graph),
    realmzRoot: path.resolve(args["realmz-root"]),
    outputRoot: path.resolve(args.output),
  });
  process.stdout.write(`${JSON.stringify({
    realmzCommit: result.manifest.realmzCommit,
    fileCount: result.manifest.fileCount,
    totalSizeBytes: result.manifest.totalSizeBytes,
    manifestSha256: result.manifestSha256,
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
