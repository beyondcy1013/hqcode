import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const STATIC_DIR = fileURLToPath(new URL("../static", import.meta.url));
const DYNAMIC_ASSET_PATHS = new Set(["/assets/favicon.svg"]);

function extractLocalAssets(htmlPath) {
  const html = readFileSync(htmlPath, "utf8");
  const assets = new Map();
  for (const match of html.matchAll(/(?:href|src)=["'](\/assets\/[^"']+)["']/g)) {
    const rawUrl = match[1];
    const parsed = new URL(rawUrl, "http://webclx.local");
    const assetPath = parsed.pathname;
    const version = parsed.searchParams.get("v");
    const entry = {
      rawUrl,
      assetPath,
      version,
      query: parsed.search,
    };
    const existing = assets.get(assetPath);
    if (existing) {
      assert.equal(
        existing.rawUrl,
        entry.rawUrl,
        `${path.basename(htmlPath)} references ${assetPath} inconsistently: ${existing.rawUrl} vs ${entry.rawUrl}`,
      );
    } else {
      assets.set(assetPath, entry);
    }
  }
  return assets;
}

const indexAssets = extractLocalAssets(path.join(STATIC_DIR, "index.html"));
const terminalAssets = extractLocalAssets(path.join(STATIC_DIR, "terminal.html"));

test("every local /assets reference in index.html and terminal.html exists under static/", () => {
  for (const [pageName, assets] of [
    ["index.html", indexAssets],
    ["terminal.html", terminalAssets],
  ]) {
    assert.ok(assets.size > 0, `${pageName} should reference local /assets files`);
    for (const [assetPath] of assets) {
      if (DYNAMIC_ASSET_PATHS.has(assetPath)) {
        continue;
      }
      const relativePath = assetPath.replace(/^\/assets\//, "");
      const resolvedPath = path.resolve(STATIC_DIR, relativePath);
      assert.ok(
        resolvedPath.startsWith(`${STATIC_DIR}${path.sep}`),
        `${pageName} asset path ${assetPath} must stay inside static/`,
      );
      let stat;
      try {
        stat = statSync(resolvedPath);
      } catch (error) {
        assert.fail(`${pageName} references missing static asset ${assetPath}: ${error.message}`);
      }
      assert.ok(
        stat.isFile(),
        `${pageName} asset ${assetPath} must resolve to a regular file at ${resolvedPath}`,
      );
    }
  }
});

test("shared /assets references between index.html and terminal.html use identical ?v= versions", () => {
  const sharedAssets = [...indexAssets.keys()].filter((assetPath) => terminalAssets.has(assetPath));
  assert.ok(
    sharedAssets.length > 0,
    "index.html and terminal.html should share common /assets dependencies",
  );

  for (const assetPath of sharedAssets) {
    const indexEntry = indexAssets.get(assetPath);
    const terminalEntry = terminalAssets.get(assetPath);
    if (!DYNAMIC_ASSET_PATHS.has(assetPath)) {
      assert.ok(
        indexEntry.version,
        `shared asset ${assetPath} in index.html should declare a ?v= version key`,
      );
      assert.ok(
        terminalEntry.version,
        `shared asset ${assetPath} in terminal.html should declare a ?v= version key`,
      );
    }
    assert.equal(
      indexEntry.version,
      terminalEntry.version,
      `shared asset ${assetPath} ?v= drifted: index.html=${indexEntry.version} vs terminal.html=${terminalEntry.version}`,
    );
    assert.equal(
      indexEntry.query,
      terminalEntry.query,
      `shared asset ${assetPath} query string drifted: index.html=${indexEntry.rawUrl} vs terminal.html=${terminalEntry.rawUrl}`,
    );
  }
});
