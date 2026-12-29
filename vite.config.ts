import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Connect, Plugin } from "vite";
import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { ENTRY_PAGES } from "./shared/entry-pages.ts";
import { DurationSequencer } from "./scripts/testing/duration-sequencer.ts";
import { hostE2eOnly, portableE2eFiles } from "./scripts/testing/host-e2e.ts";
import { hostTimeout, WAIT_TIMEOUT_MS } from "./server/testing/host-timeout.ts";

// The About dialog's version, inlined at build time: the preload bridge is
// absent in dev.
const { version } = JSON.parse(
  readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8"),
) as { version: string };

const root = fileURLToPath(new URL(".", import.meta.url));
const workers = Number(process.env.OMB_VITEST_WORKERS) || 1;
const page = (file: string) => fileURLToPath(new URL(file, import.meta.url));

function entryPages(): Plugin {
  const rewrite: Connect.NextHandleFunction = (req, _res, next) => {
    const route = ENTRY_PAGES.map((name) => `/${name}`).find((path) => req.url === path || req.url?.startsWith(`${path}?`));
    if (route) req.url = `${route}.html${req.url!.slice(route.length)}`;
    next();
  };
  return {
    name: "entry-pages",
    configureServer: (server) => void server.middlewares.use(rewrite),
    configurePreviewServer: (server) => void server.middlewares.use(rewrite),
  };
}

const include = [
  "evals/**/*.test.ts",
  "server/**/*.test.ts",
  "electron/**/*.test.mjs",
  "src/**/*.test.ts",
  "shared/**/*.test.ts",
  "packages/**/*.test.ts",
  "companion/**/*.test.ts",
  "enterprise/**/*.test.ts",
  "connector/**/*.test.ts",
  "scripts/**/*.test.mjs",
  "scripts/**/*.test.ts",
];

export default defineConfig({
  plugins: [react(), tailwindcss(), entryPages()],
  build: {
    rollupOptions: {
      input: { index: page("./index.html"), ...Object.fromEntries(ENTRY_PAGES.map((name) => [name, page(`./${name}.html`)])) },
      output: {
        // Browsers run a module worker only when it is served as JavaScript, and web servers often have no type for .mjs.
        assetFileNames: ({ names }) => `assets/[name]-[hash]${names.some((name) => name.endsWith(".mjs")) ? ".js" : "[extname]"}`,
        // A cold page fetched about 200 chunks before its first conversation, half of them under 5 KB: over HTTP/1.1
        // that is a queue of round trips six at a time. Chunks under this size join a chunk loaded with them.
        experimentalMinChunkSize: 10_000,
        manualChunks(id) {
          if (/[\\/]src[\\/]locales[\\/]en\.json$/.test(id)) return "locale-en";
          if (!id.includes("node_modules")) return undefined;
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "vendor-react";
          if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) return "vendor-icons";
          // Math stays in its own chunk, loaded only when a message has math (ChatMarkdown.tsx).
          if (/[\\/]node_modules[\\/](katex|rehype-katex)[\\/]/.test(id)) return undefined;
          if (/[\\/]node_modules[\\/](react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|unified|vfile)[\\/]/.test(id)) return "vendor-markdown";
          if (/[\\/]node_modules[\\/]ag-grid-(community|react)[\\/]/.test(id)) return "vendor-ag-grid";
          if (/[\\/]node_modules[\\/](codemirror|@codemirror|@lezer)[\\/]/.test(id)) return "vendor-codemirror";
          if (/[\\/]node_modules[\\/]@novnc[\\/]/.test(id)) return "vendor-novnc";
          return undefined;
        },
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  test: {
    environment: "node",
    // Node 25+ defines localStorage before happy-dom. Without this flag the getter
    // shadows the DOM storage, so UI tests see an empty or missing store.
    execArgv: ["--no-experimental-webstorage"],
    include,
    // OMB_VITEST_E2E=host (CI's Windows and macOS shards) leaves the e2e files that run on Linux only, and
    // OMB_VITEST_SKIP the slow e2e files a pull request leaves to main (prDeferredE2e in scripts/ci-scope.mjs).
    exclude: [...configDefaults.exclude, ...(hostE2eOnly() ? portableE2eFiles(root, include) : []),
      ...(process.env.OMB_VITEST_SKIP ?? "").split(/\s+/).filter(Boolean)],
    setupFiles: ["server/testing/setup.ts", "src/testing/all-locales.ts"],
    globalSetup: process.env.OMB_TEST_SERVER_BUNDLE === "1" ? ["server/testing/build-server-bundle.ts"] : [],
    // One file at a time by default: the suite spawns fake provider CLIs and real
    // harness servers, which a laptop feels. CI sets its runner's count (scripts/ci-scope.mjs).
    fileParallelism: workers > 1,
    maxWorkers: workers,
    // --shard splits the files by recorded CI seconds, not count
    sequence: { sequencer: DurationSequencer },
    // In CI only (CI=true, as retriesInCi in scripts/testing/ci-retry-list.mjs
    // reads it), a failed test runs once more, and the known flakes in
    // scripts/testing/ci-retry-list.json twice more. A test that passed on a
    // retry is reported as a warning in its job's summary.
    retry: /^(1|true)$/i.test(process.env.CI ?? "") ? 1 : 0,
    runner: "./scripts/testing/ci-retry-runner.ts",
    // Doubled on Windows, whose runners are about 1.45x slower.
    testTimeout: hostTimeout(20_000),
    hookTimeout: hostTimeout(30_000),
    expect: { poll: { timeout: WAIT_TIMEOUT_MS } },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // IPv4 explicitly — a bare ::1 bind makes localhost a coin-flip for
    // clients that resolve IPv4 first
    host: "127.0.0.1",
    port: Number(process.env.OMB_UI_PORT) || 5199,
    // packager output lands inside the repo — its HTML files must never
    // trigger dev full-page reloads
    watch: {
      ignored: ["**/release/**", "**/build/**", "**/dist/**", "**/electron/resources/**"],
    },
    // the harness server owns every provider process; the app only ever
    // talks to /api — clients hold no transports
    proxy: {
      "/api": {
        ws: true,
        target: `http://127.0.0.1:${process.env.OMB_PORT || process.env.OGB_PORT || 8799}`,
      },
      "/.well-known/openmausbot/environment": {
        target: `http://127.0.0.1:${process.env.OMB_PORT || process.env.OGB_PORT || 8799}`,
      },
    },
  },
});
