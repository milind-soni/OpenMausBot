// Builds the app's page in a process of its own: two production builds in one process need more than Node's default heap.
//   node --max-old-space-size=8192 scripts/perf-gate/build.mjs OUT_DIR [--profile]
import { join } from "node:path";
import { build } from "vite";

const root = join(import.meta.dirname, "..", "..");
const [outDir, variant] = process.argv.slice(2);
if (!outDir) throw new Error("build.mjs needs the folder to build into");

await build({
  configFile: join(root, "vite.config.ts"), root, logLevel: "error", mode: "production",
  build: { outDir, emptyOutDir: true, reportCompressedSize: false, chunkSizeWarningLimit: 100_000 },
  ...(variant === "--profile" ? { resolve: { alias: [{ find: /^react-dom\/client$/, replacement: "react-dom/profiling" }] }, esbuild: { keepNames: true } } : {}),
});
