// What the browser tests share, prepared once before they run side by side: agent-browser with its Chrome, and the app's
// page as a bundle in OUT_DIR (OMB_PREVIEW_BUNDLE).
import { resolve } from "node:path";
import { ensureUiBrowser, ENTRIES } from "./control-omb-ui.ts";
import { bundlePreviews } from "./preview-fixture.ts";

const outDir = process.argv[2];
if (!outDir) {
  console.error("usage: node --experimental-strip-types scripts/testing/prepare-ui-tests.ts OUT_DIR");
  process.exit(1);
}
await Promise.all([
  ensureUiBrowser(process.env, (line) => console.log(line)),
  bundlePreviews([ENTRIES.threads.entry], resolve(outDir)),
]);
