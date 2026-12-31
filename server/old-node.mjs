// The npm command loads this file on whatever Node.js is installed: Node.js 12 must be able to run its syntax.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** What to tell someone whose Node.js is older than the one package.json declares, or null. No readable minimum means null. */
function oldNodeLine() {
  let needed;
  try {
    const { engines } = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
    needed = /^>=\s*(\d+(\.\d+)*)/.exec(engines.node)[1];
  } catch {
    return null;
  }
  const found = process.versions.node;
  if (found.localeCompare(needed, "en", { numeric: true }) >= 0) return null;
  return `MausBot needs Node.js ${needed} or newer, but this computer has Node.js ${found}. Install the new version from https://nodejs.org, then run the same command again.`;
}

/** For what starts or installs the server, which runs only on the declared Node.js. */
export function requireDeclaredNode() {
  const line = oldNodeLine();
  if (line !== null) throw new Error(line);
}

/** `error` from importing the program, or in its place the plain line when it is how an older Node.js fails to load it:
 * a module it does not have, or syntax it cannot read. */
export function loadFailure(error) {
  const line = error instanceof SyntaxError || error.code === "ERR_UNKNOWN_BUILTIN_MODULE" ? oldNodeLine() : null;
  return line === null ? error : new Error(line);
}
