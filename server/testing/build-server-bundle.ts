// vitest's globalSetup when OMB_TEST_SERVER_BUNDLE=1 (server-bundle.ts): builds the server's bundle once, before any test.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("../../scripts/bundle-server.mjs", import.meta.url))], { stdio: ["ignore", "ignore", "inherit"] });
};
