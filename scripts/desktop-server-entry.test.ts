import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-entry-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const cacheFolder = () => join(root, "cache", readdirSync(join(root, "cache"))[0]!);

/** One start of `version`, whose one changed chunk is called after its content, as esbuild names it; its clean-up runs after
 * 50 ms instead of 10 s. Returns the number of compiled files it leaves. */
function start(version: string, chunk: string) {
  const app = join(root, "app");
  rmSync(app, { recursive: true, force: true });
  mkdirSync(app, { recursive: true });
  copyFileSync(join(import.meta.dirname, "desktop-server-entry.mjs"), join(app, "desktop-entry.mjs"));
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", version }));
  writeFileSync(join(app, "kept-AAAAAAAA.js"), "export const kept = () => 1;\n");
  writeFileSync(join(app, `chunk-${chunk}.js`), `export const name = ${JSON.stringify(chunk)};\n`);
  writeFileSync(join(app, "index.js"), `import "./kept-AAAAAAAA.js"; import "./chunk-${chunk}.js"; setTimeout(() => {}, 400);\n`);
  const soon = `data:text/javascript,const real = setTimeout; globalThis.setTimeout = (run, ms) => real(run, ms === 10_000 ? 50 : ms);`;
  execFileSync(process.execPath, ["--import", soon, join(app, "desktop-entry.mjs")], { env: { PATH: process.env.PATH, OMB_SERVER_COMPILE_CACHE: join(root, "cache") }, stdio: "pipe" });
  return readdirSync(cacheFolder(), { withFileTypes: true }).filter((entry) => entry.isFile() && /^[0-9a-f]{1,8}$/.test(entry.name)).length;
}

const ALL = 3, CHANGED = 2;

it("keeps the compiled code of the running version only", () => {
  expect(start("1.0.0", "BBBBBBBB")).toBe(ALL);
  expect(start("1.0.0", "BBBBBBBB")).toBe(ALL);
  for (const [version, chunk] of [["1.0.1", "CCCCCCCC"], ["1.0.2", "DDDDDDDD"]] as const) {
    expect(start(version, chunk)).toBe(CHANGED);
    expect(start(version, chunk)).toBe(ALL);
  }
}, 30_000);

it("leaves other files alone, and an entry it cannot delete costs the next start nothing", () => {
  start("1.0.0", "BBBBBBBB");
  mkdirSync(join(cacheFolder(), "00000000"));
  writeFileSync(join(cacheFolder(), "README"), "kept");
  expect(start("1.0.1", "CCCCCCCC")).toBe(CHANGED);
  expect(start("1.0.1", "CCCCCCCC")).toBe(ALL);
  expect(start("1.0.1", "CCCCCCCC")).toBe(ALL);
  expect(readdirSync(cacheFolder())).toEqual(expect.arrayContaining(["00000000", "README"]));
}, 30_000);
