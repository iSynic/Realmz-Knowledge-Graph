(function installStaticSourceAdapter() {
  "use strict";

  const script = document.currentScript;
  if (!script?.src) return;

  const nativeFetch = window.fetch.bind(window);
  const manifestUrl = new URL("source-manifest.json", script.src);
  let manifestPromise;

  function jsonResponse(payload, status) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  function loadManifest() {
    manifestPromise ??= nativeFetch(manifestUrl, { cache: "no-cache" }).then(async (response) => {
      if (!response.ok) throw new Error(`Source manifest request failed (${response.status}).`);
      const manifest = await response.json();
      const entries = new Map();
      for (const entry of manifest.files ?? []) {
        if (typeof entry.path === "string" && typeof entry.url === "string") {
          entries.set(entry.path, entry);
        }
      }
      return entries;
    });
    return manifestPromise;
  }

  window.fetch = async function staticSourceFetch(input, init) {
    const requestUrl = new URL(typeof input === "string" ? input : input.url, window.location.href);
    if (requestUrl.pathname !== "/file-content.json") return nativeFetch(input, init);

    const requestedPath = requestUrl.searchParams.get("path") ?? "";
    if (!requestedPath || requestedPath.includes("\0") || requestedPath.includes("\\")) {
      return jsonResponse({ error: "Invalid source path" }, 400);
    }

    try {
      const entries = await loadManifest();
      const entry = entries.get(requestedPath);
      if (!entry) return jsonResponse({ error: "Source file is not included in this static snapshot" }, 404);

      const sourceResponse = await nativeFetch(new URL(entry.url, manifestUrl), { cache: "force-cache" });
      if (!sourceResponse.ok) return jsonResponse({ error: "Source snapshot file was not found" }, 404);
      const content = await sourceResponse.text();
      return jsonResponse({
        path: entry.path,
        language: entry.language,
        content,
        sizeBytes: entry.sizeBytes,
        lineCount: entry.lineCount,
      }, 200);
    } catch (error) {
      return jsonResponse({
        error: error instanceof Error ? error.message : "Unable to load the source snapshot",
      }, 500);
    }
  };
}());
