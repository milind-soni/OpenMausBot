import { existsSync, readFileSync } from "node:fs";

/** The rows of a log that another process may be writing to: the last one counts once its line has ended. */
export function jsonLines<T = any>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}
