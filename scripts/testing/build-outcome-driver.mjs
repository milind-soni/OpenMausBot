import { build } from 'esbuild';
import { resolve } from 'node:path';
import { serverLocalePlugin } from '../server-locale-plugin.mjs';
const root = process.cwd();
await build({
  stdin: { contents: 'export { createAcpDriver } from "./server/drivers/acp/core.ts";', resolveDir: root, sourcefile: 'outcome-driver-probe.ts' },
  outfile: resolve(root, 'dist-server/outcome-driver-probe.js'),
  bundle: true, platform: 'node', target: 'node20', format: 'esm',
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  plugins: [serverLocalePlugin],
});
