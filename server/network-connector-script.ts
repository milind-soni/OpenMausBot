import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
let built: Promise<string> | null = null;

/** The network connector program as one file: the copy bundled beside the server, or, run from the source tree, built
 * once from scripts/network-connector.mjs. */
export function networkConnectorScript(here = HERE): Promise<string> {
  const bundled = join(here, "network-connector.js");
  if (existsSync(bundled)) return Promise.resolve(readFileSync(bundled, "utf8"));
  built ??= (async () => {
    const esbuild = "esbuild";
    const { build } = await import(esbuild) as typeof import("esbuild");
    const out = await build({ entryPoints: [resolve(here, "..", "scripts", "network-connector.mjs")], bundle: true, platform: "node", target: "node22", format: "esm", write: false, logLevel: "silent" });
    return out.outputFiles[0]!.text;
  })();
  return built;
}
