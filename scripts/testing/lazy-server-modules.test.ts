// One static import anywhere makes esbuild run the module when the bundle loads, so each of these stays a first-use import.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url);
const FIRST_USE_ONLY = /^\s*import\s+(?!type\b)[^;]*?from\s+["'](tar|undici|@hpke\/core)["']/m;

it("the server loads tar, undici and the phone-secret cipher at first use", () => {
  const files = execFileSync("git", ["ls-files", "server", "shared", "packages"], { cwd: ROOT, encoding: "utf8" }).split("\n")
    .filter((file) => file.endsWith(".ts") && !file.includes(".test.") && !file.includes("/testing/"));
  expect(files.filter((file) => FIRST_USE_ONLY.test(readFileSync(new URL(file, ROOT), "utf8")))).toEqual([]);
});

it("a command for a running workspace starts without the server's own command line and its other languages", () => {
  const refuse = `import { registerHooks } from "node:module"; registerHooks({ load(url, context, next) { if (/server\\/(cli|server-line-packs)\\.ts/.test(url)) throw new Error("loaded " + url); return next(url, context); } });`;
  const run = (...args: string[]) => execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", `data:text/javascript,${encodeURIComponent(refuse)}`, "server/openmausbot.ts", ...args], { cwd: ROOT, encoding: "utf8", stdio: "pipe" });
  expect(run("bots", "--help")).toContain("openmausbot bots");
  expect(() => run("--version")).toThrow(/loaded .*server\/cli\.ts/);
});
