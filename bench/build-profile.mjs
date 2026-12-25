import { build } from "/home/user/main/node_modules/vite/dist/node/index.js";
process.chdir(process.env.SRC);
await build({ configFile: process.env.SRC + "/vite.config.ts", root: process.env.SRC, logLevel: "warn", mode: "production", cacheDir: "/home/user/bench/vite-cache-" + process.env.OUT.split("/").pop() + "",
  build: { outDir: process.env.OUT, emptyOutDir: true, reportCompressedSize: false, chunkSizeWarningLimit: 100000, minify: process.env.MIN === "0" ? false : "esbuild", sourcemap: false },
  resolve: { alias: [{ find: /^react-dom\/client$/, replacement: "react-dom/profiling" }] }, esbuild: { keepNames: true } });
