// @vitest-environment happy-dom
// Every test file's setup loads this module, the renderer's included: Vite rewrites `new URL("…", import.meta.url)` there.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "./cleanup.ts";
import { bundledServerArgs } from "./server-bundle.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = join(ROOT, "server", "index.ts");
const BUNDLE = join(ROOT, "dist-server", "index.js");

describe("the server a test starts from the bundle", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-server-bundle-"));
  afterAll(() => removeTempDir(dir));
  const prelude = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return pathToFileURL(join(dir, name)).href;
  };

  it("replaces the entry point and leaves every other argument", () => {
    const quiet = prelude("quiet.mjs", "globalThis.ready = true;");
    expect(bundledServerArgs(["--experimental-strip-types", "--import", quiet, SOURCE, "--port", "0"]))
      .toEqual(["--experimental-strip-types", "--import", quiet, BUNDLE, "--port", "0"]);
  });

  it("keeps the sources for a prelude that rewrites one as it loads, or that cannot be read", () => {
    const clock = prelude("clock.mjs", 'import { registerHooks } from "node:module";');
    const inline = `data:text/javascript,${encodeURIComponent('import { registerHooks } from "node:module";')}`;
    for (const hook of [clock, fileURLToPath(clock), inline, join(dir, "missing.mjs")]) {
      const args = ["--import", hook, SOURCE];
      expect(bundledServerArgs(args)).toEqual(args);
    }
  });

  it("leaves a process that is not the server alone", () => {
    const args = [join(ROOT, "server", "testing", "fake-claude-cli.ts"), SOURCE.replace("index.ts", "cli.ts")];
    expect(bundledServerArgs(args)).toEqual(args);
  });
});
