// The desktop ships the companion outside app.asar, without node_modules.
// Bundle its relay transport dependency along with the sidecar entry point.
import { build } from "esbuild";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);

export async function bundleCompanion(outdir = join(root, "dist-companion")) {
  rmSync(outdir, { recursive: true, force: true });
  await build({
    entryPoints: { index: join(root, "companion/src/index.ts"), desktop: join(root, "companion/src/e2e/desktop.ts") },
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outdir,
    // ws falls back to JavaScript when these optional native accelerators
    // are absent. Do not embed the build host's native modules in a release.
    external: ["bufferutil", "utf-8-validate"],
    banner: {
      js: 'import { createRequire as __ombCreateRequire } from "node:module";\nconst require = __ombCreateRequire(import.meta.url);',
    },
  });
  writeFileSync(join(outdir, "package.json"), '{"type":"module"}\n');
  copyFileSync(join(dirname(require.resolve("ws/package.json")), "LICENSE"), join(outdir, "ws-LICENSE.txt"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await bundleCompanion();
