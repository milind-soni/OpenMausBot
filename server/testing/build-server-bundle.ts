// vitest's globalSetup when OMB_TEST_SERVER_BUNDLE=1 (server-bundle.ts): builds the server's bundle once, before any test,
// in a folder of this run's own, which nothing packages.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

import { removeTempDir } from "./cleanup.ts";

/** How the server asks whether it runs from its sources. The tests' bundle says yes, as the sources it stands in for do:
 * a built server registers with OpenMausBot's live connected-apps service, refuses a browser on this machine that a
 * development server lets in, and signs ChatGPT accounts in another way. */
const RUNS_FROM_SOURCES = 'import.meta.url.endsWith(".ts")';

export default (project: TestProject) => {
  const folder = fileURLToPath(new URL(`../../dist-server-tests-${process.pid}`, import.meta.url));
  execFileSync(process.execPath, [fileURLToPath(new URL("../../scripts/bundle-server.mjs", import.meta.url)), basename(folder)], { stdio: "pipe" });
  const asking = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".js"))
    .map((file) => ({ path: join(folder, file), code: readFileSync(join(folder, file), "utf8") }))
    .filter(({ code }) => code.includes(RUNS_FROM_SOURCES));
  if (!asking.length) throw new Error(`The server no longer asks ${RUNS_FROM_SOURCES}: its tests' bundle would act as a released server`);
  for (const { path, code } of asking) writeFileSync(path, code.replaceAll(RUNS_FROM_SOURCES, "true"));
  project.provide("serverBundle", join(folder, "index.js"));
  return () => removeTempDir(folder);
};
