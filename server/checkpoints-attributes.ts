import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Git converts line endings, encodings and `$Id$` on the way in and out, and runs filters, as attributes say. Git's
 * info/attributes outranks every .gitattributes and the person's own attributes file, so a shadow stores and returns the
 * bytes a file has. */
const RULE = "* -text -ident -filter !working-tree-encoding\n";

/** Says that a shadow stores exact bytes, whatever the rule above it says. Older versions look for their rule at the
 * start of the file, so it comes second. */
const EXACT_MARKER = "# openmausbot: exact bytes";

/** What the files written before the marker start with: never changes with RULE. */
const RULE_BEFORE_MARKER = "* -text -ident -filter !working-tree-encoding\n";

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
  writeFileSync(`${file}.new`, `${RULE}${EXACT_MARKER}\n${convertedRefs}`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

export function storesExactBytes(env: NodeJS.ProcessEnv): boolean {
  const attributes = readAttributes(env);
  return attributes.startsWith(RULE_BEFORE_MARKER) || attributes.split("\n").includes(EXACT_MARKER);
}

/** False when another version's rule is in the file: what the index holds may then not be what RULE would store. */
export function hasCurrentRule(env: NodeJS.ProcessEnv): boolean {
  return readAttributes(env).startsWith(RULE);
}

/** The lines naming the versions stored with git's conversions, for writeAttributes. */
export function convertedLines(env: NodeJS.ProcessEnv): string {
  return readAttributes(env).split("\n").filter((line) => line.startsWith("# refs/")).map((line) => `${line}\n`).join("");
}

/** Whether a kept version was stored with git's conversions, before its shadow kept exact bytes. */
export function keptConverted(env: NodeJS.ProcessEnv, ref: string): boolean {
  return readAttributes(env).split("\n").includes(`# ${ref}`);
}
