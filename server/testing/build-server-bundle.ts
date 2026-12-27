// vitest's globalSetup when OMB_TEST_SERVER_BUNDLE=1 (server-bundle.ts): builds the server's bundle once, before any test,
// in a folder of this run's own, which nothing packages.
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

import { removeTempDir } from "./cleanup.ts";

export default (project: TestProject) => {
  const folder = fileURLToPath(new URL(`../../dist-server-tests-${process.pid}`, import.meta.url));
  execFileSync(process.execPath, [fileURLToPath(new URL("../../scripts/bundle-server.mjs", import.meta.url)), basename(folder)], { stdio: "pipe" });
  project.provide("serverBundle", join(folder, "index.js"));
  return () => removeTempDir(folder);
};
