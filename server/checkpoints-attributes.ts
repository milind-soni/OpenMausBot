import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Git converts line endings, encodings and `$Id$` on the way in and out, and runs filters, as attributes say. Git's
 * info/attributes outranks every .gitattributes and the person's own attributes file, so a shadow stores and returns the
 * bytes a file has. */
const EXACT_BYTES = "* -text -ident -filter !working-tree-encoding\n";

function attributesFile(env: NodeJS.ProcessEnv): string {
  return join(env.GIT_DIR!, "info", "attributes");
}

function readAttributes(env: NodeJS.ProcessEnv): string {
  try {
    return readFileSync(attributesFile(env), "utf8");
  } catch {
    return "";
  }
}

export function writeAttributes(env: NodeJS.ProcessEnv, convertedRefs: string): void {
  const file = attributesFile(env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, EXACT_BYTES + convertedRefs, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

export function storesExactBytes(env: NodeJS.ProcessEnv): boolean {
  return readAttributes(env).startsWith(EXACT_BYTES);
}

/** Whether a kept version was stored with git's conversions, before its shadow kept exact bytes. */
export function keptConverted(env: NodeJS.ProcessEnv, ref: string): boolean {
  return readAttributes(env).split("\n").includes(`# ${ref}`);
}
