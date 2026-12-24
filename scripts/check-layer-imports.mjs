// Ratchets cross-layer relative imports across `server/`, `src/`, `electron/`, and `companion/`.
// Strict zero-coupling boundaries stay at 0; legacy cross-layer pairs may only shrink over time.
// Shared pure logic belongs in `shared/`, `packages/`, or zero-dep `electron/tailnet.mjs` when `app.asar` needs it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LAYERS = ["server", "src", "electron", "companion"];

/** Maximum allowed relative cross-layer import specifiers per `(from->to)` edge. Numbers may only go down. */
export const LAYER_IMPORT_CEILINGS = Object.freeze({
  "electron->server": 0,
  "electron->src": 0,
  "electron->companion": 0,
  "companion->electron": 0,
  "companion->server": 0,
  "companion->src": 0,
  "src->server": 0,
  "src->companion": 0,
  "server->companion": 9,
  "server->src": 40,
  "server->electron": 53,
  "src->electron": 178,
});

const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;

function trackedSourceFiles(root = ROOT) {
  const out = execFileSync("git", ["ls-files", ...LAYERS], { cwd: root, encoding: "utf8" });
  return out
    .split("\n")
    .filter((file) => /\.(ts|tsx|mjs|cjs)$/.test(file))
    .filter((file) => !file.includes(".test.") && !file.includes(".node-test.") && !file.includes("/testing/") && !file.startsWith("electron/vendor/"));
}

/**
 * Scans tracked source files and compares every cross-layer import count against `LAYER_IMPORT_CEILINGS`.
 * Returns `{ counts, edges, problems }`.
 */
export function checkLayerImports({ root = ROOT, ceilings = LAYER_IMPORT_CEILINGS } = {}) {
  const counts = Object.fromEntries(Object.keys(ceilings).map((edge) => [edge, 0]));
  const edges = Object.fromEntries(Object.keys(ceilings).map((edge) => [edge, []]));

  for (const file of trackedSourceFiles(root)) {
    const fromLayer = file.split("/")[0];
    let text;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const match of text.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file.replaceAll("\\", "/")), specifier));
      const toLayer = resolved.split("/")[0];
      if (!LAYERS.includes(toLayer) || toLayer === fromLayer) continue;
      const key = `${fromLayer}->${toLayer}`;
      counts[key] = (counts[key] ?? 0) + 1;
      (edges[key] ??= []).push(`${file} -> ${resolved}`);
    }
  }

  const problems = [];
  for (const [edge, max] of Object.entries(ceilings)) {
    const actual = counts[edge] ?? 0;
    if (actual > max) {
      problems.push(
        max === 0
          ? `${edge} is forbidden (found ${actual}): ${(edges[edge] ?? []).slice(0, 5).join(", ")}`
          : `${edge} grew to ${actual} imports (ceiling ${max}): move shared code into shared/ or packages/ instead of adding new cross-layer imports`,
      );
    }
  }
  return { counts, edges, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { counts, problems } = checkLayerImports();
  if (problems.length > 0) {
    console.error("Cross-layer import ratchet failed:");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  const summary = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([edge, count]) => `${edge}=${count}/${LAYER_IMPORT_CEILINGS[edge]}`)
    .join(", ");
  console.log(`Layer import boundaries OK (${summary || "all zero"}).`);
}
