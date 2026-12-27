import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { wronglyTyped } from "./check-built-file-types.ts";

it("names the built files the app's server has no content type for", async () => {
  const dist = mkdtempSync(join(tmpdir(), "omb-built-types-"));
  onTestFinished(() => rmSync(dist, { recursive: true, force: true }));
  mkdirSync(join(dist, "assets"));
  for (const name of ["index.html", "assets/app.js", "assets/app.css", "assets/worker.mjs", "assets/map.bcmap", "assets/LICENSE_FONT", "assets/model.wasm", "assets/two words.js"]) writeFileSync(join(dist, name), "x");

  const { files, problems } = await wronglyTyped(dist);
  expect(files).toBe(8);
  expect(problems.sort()).toEqual([
    "assets/model.wasm: no content type for .wasm",
    "assets/two words.js: a script sent as text/html",
    "assets/worker.mjs: a script sent as application/octet-stream",
  ]);
});
