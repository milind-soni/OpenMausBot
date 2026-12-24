import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { it } from "vitest";

it("fetches through Undici in a split server bundle", async () => {
  const outdir = await mkdtemp(join(tmpdir(), "omb-chat-fetch-bundle-"));
  try {
    await build({
      entryPoints: [fileURLToPath(new URL("./openai-chat-fetch.ts", import.meta.url))],
      bundle: true,
      splitting: true,
      platform: "node",
      target: "node20",
      format: "esm",
      outdir,
      outExtension: { ".js": ".mjs" },
      sourcemap: "inline",
      banner: {
        js: 'import { createRequire as __ombCreateRequire } from "node:module";\nconst require = __ombCreateRequire(import.meta.url);',
      },
    });

    const entry = pathToFileURL(join(outdir, "openai-chat-fetch.mjs")).href;
    await promisify(execFile)(process.execPath, [
      "--enable-source-maps",
      "--input-type=module",
      "-e",
      `import { strictEqual } from "node:assert";
       const { fetchPastLimit } = await import(process.argv[1]);
       const response = await fetchPastLimit("data:text/plain,ok", {});
       strictEqual(await response.text(), "ok");`,
      entry,
    ], { timeout: 5_000 });
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
}, 10_000);
