import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-npm-cli-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Runs `openmausbot start` from a package with this `engines` and `program`. */
function start(engines, program) {
  mkdirSync(join(root, "dist-server"));
  copyFileSync(join(import.meta.dirname, "npm-cli.mjs"), join(root, "cli.js"));
  copyFileSync(join(import.meta.dirname, "..", "server", "old-node.mjs"), join(root, "dist-server", "old-node.mjs"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", engines }));
  writeFileSync(join(root, "dist-server", "openmausbot.js"), program);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "cli.js"), "start"], { encoding: "utf8" });
  return { status, stdout, stderr };
}

const [major, minor] = process.versions.node.split(".").map(Number);
const RUNS = "console.log(process.argv[2]); process.exitCode = 3;";
const ran = { status: 3, stdout: "start\n", stderr: "" };
const MISSING_MODULE = `import "node:not-in-this-version";`;
const UNREADABLE = "const pattern = /a/vu;";

it.each([
  [`${major + 1}`, MISSING_MODULE], [`${major}.${minor + 1}`, MISSING_MODULE], ["100", MISSING_MODULE], ["100", UNREADABLE],
])("says which Node.js it needs when that is %s and the program does not load: %s", (needed, program) => {
  expect(start({ node: `>=${needed}` }, program)).toEqual({
    status: 1,
    stdout: "",
    stderr: `MausBot needs Node.js ${needed} or newer, but this computer has Node.js ${process.versions.node}. Install the new version from https://nodejs.org, then run the same command again.\n`,
  });
});

it("runs a program that loads on a Node.js older than the declared one", () => {
  expect(start({ node: ">=100" }, RUNS)).toEqual(ran);
});

it.each([
  { node: ">=9" }, { node: `>=${major}` }, { node: `>=${major}.${minor}` }, { node: `>=${process.versions.node}` }, { node: "100.x" }, { node: "^100" }, undefined,
])("shows the program's own failure when the Node.js is new enough or the range cannot be read: %o", (engines) => {
  const { status, stderr } = start(engines, MISSING_MODULE);
  expect(status).toBe(1);
  expect(stderr).toContain("No such built-in module: node:not-in-this-version");
});
