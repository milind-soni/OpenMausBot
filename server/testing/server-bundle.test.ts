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
const BUNDLE = join(ROOT, "dist-server-tests-1", "index.js");

describe("the server a test starts from the bundle", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-server-bundle-"));
  afterAll(() => removeTempDir(dir));
  const prelude = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return pathToFileURL(join(dir, name)).href;
  };

  it("replaces the entry point and leaves every other argument", () => {
    const quiet = prelude("quiet.mjs", "globalThis.ready = true;");
    expect(bundledServerArgs(BUNDLE, ["--experimental-strip-types", "--import", quiet, SOURCE, "--port", "0"]))
      .toEqual(["--experimental-strip-types", "--import", quiet, BUNDLE, "--port", "0"]);
  });

  const clock = prelude("clock.mjs", 'import { registerHooks } from "node:module";');
  const inline = `data:text/javascript,${encodeURIComponent('import { registerHooks } from "node:module";')}`;
  const patch = prelude("patch.mjs", 'import { Store } from "../store.ts";');

  it("keeps the sources for a prelude that rewrites one of the server's modules, imports one, or cannot be read", () => {
    for (const hook of [clock, fileURLToPath(clock), inline, patch, join(dir, "missing.mjs")]) {
      for (const args of [["--import", hook, SOURCE], [`--import=${hook}`, SOURCE], ["-r", hook, SOURCE]]) expect(bundledServerArgs(BUNDLE, args)).toEqual(args);
    }
  });

  it("reads the preludes in NODE_OPTIONS too", () => {
    expect(bundledServerArgs(BUNDLE, [SOURCE], `--max-old-space-size=900 --import=${inline}`)).toEqual([SOURCE]);
    expect(bundledServerArgs(BUNDLE, [SOURCE], `--import ${clock}`)).toEqual([SOURCE]);
    expect(bundledServerArgs(BUNDLE, [SOURCE], "--max-old-space-size=900")).toEqual([BUNDLE]);
  });

  it("leaves a process that is not the server alone", () => {
    const args = [join(ROOT, "server", "testing", "fake-claude-cli.ts"), SOURCE.replace("index.ts", "cli.ts")];
    expect(bundledServerArgs(BUNDLE, args)).toEqual(args);
  });
});
