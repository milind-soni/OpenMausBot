import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-npm-cli-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Runs `openmausbot start` from a package that declares `needed` and holds `program`. */
function start(needed, program) {
  mkdirSync(join(root, "dist-server"));
  copyFileSync(join(import.meta.dirname, "npm-cli.mjs"), join(root, "cli.js"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", engines: { node: `>=${needed}` } }));
  writeFileSync(join(root, "dist-server", "openmausbot.js"), program);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "cli.js"), "start"], { encoding: "utf8" });
  return { status, stdout, stderr };
}

const [major, minor] = process.versions.node.split(".").map(Number);

it.each([`${major + 1}`, `${major}.${minor + 1}`, "100"])("says which Node.js it needs when that is %s, before the program loads", (needed) => {
  expect(start(needed, `import "node:not-in-this-version";`)).toEqual({
    status: 1,
    stdout: "",
    stderr: `MausBot needs Node.js ${needed} or newer, but this computer has Node.js ${process.versions.node}. Install the new version from https://nodejs.org, then run the same command again.\n`,
  });
});

it.each(["9", `${major}`, `${major}.${minor}`, process.versions.node])("runs the program when it needs Node.js %s", (needed) => {
  expect(start(needed, "console.log(process.argv[2]); process.exitCode = 3;")).toEqual({ status: 3, stdout: "start\n", stderr: "" });
});
