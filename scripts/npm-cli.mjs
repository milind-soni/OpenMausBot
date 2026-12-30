#!/usr/bin/env node
// The npm package's command. An old Node.js lacks modules the server imports, and it resolves every static import
// before it runs a line of this file, so the program itself is only ever imported dynamically.
import { readFileSync } from "node:fs";

const { engines } = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));
const needed = engines.node.replace(">=", "");
const found = process.versions.node;

if (found.localeCompare(needed, "en", { numeric: true }) < 0) {
  console.error(`MausBot needs Node.js ${needed} or newer, but this computer has Node.js ${found}. Install the new version from https://nodejs.org, then run the same command again.`);
  process.exitCode = 1;
} else {
  import("./dist-server/openmausbot.js");
}
