import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import Papa from "papaparse";

const limit = 128 * 1024;
export type CheckedFile = { path: string; sha256: string };

function privateBytes(root: string, name: string): Buffer | null {
  const parts = name.split(sep);
  if (isAbsolute(name) || name.length > 512 || parts.length > 12 ||
      parts.some(part => !/^[\w-][\w. -]*$/.test(part) || part.endsWith(".") || part.endsWith(" "))) return null;
  const target = join(root, name);
  if (!lstatSync(root).isDirectory() || realpathSync(target) !== join(realpathSync(root), name)) return null;
  const before = lstatSync(target);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) return null;
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile() || opened.nlink !== 1 ||
        opened.size !== before.size || realpathSync(target) !== join(realpathSync(root), name)) return null;
    const bytes = Buffer.alloc(before.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n, null);
      if (!count) break;
      n += count;
    }
    return n === before.size && fstatSync(fd).mtimeMs === opened.mtimeMs ? bytes.subarray(0, n) : null;
  } finally {
    closeSync(fd);
  }
}

export function inspectOutput(root: string, supplied: string, claims?: Record<string, unknown>): {
  file?: CheckedFile; issue?: string; rows?: number;
} {
  const unavailable = { issue: "I couldn't verify that file in this task's private folder." };
  if (!/\.(?:csv|json)$/i.test(supplied) || supplied.length > 1024) return unavailable;
  try {
    const target = resolve(root, supplied);
    const local = relative(root, target);
    const path = local.startsWith(".." + sep) || isAbsolute(local) ? relative(realpathSync(root), target) : local;
    const bytes = privateBytes(root, path);
    if (!bytes) return unavailable;
    const file = { path, sha256: createHash("sha256").update(bytes).digest("hex") };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    let rows: number | undefined;
    if (/\.csv$/i.test(path)) {
      const parsed = Papa.parse<string[]>(text, { delimiter: ",", skipEmptyLines: true });
      const width = parsed.data[0]?.length;
      if (!width || parsed.errors.length || parsed.data.some(row => row.length !== width)) {
        return { file, issue: "The saved CSV is empty or malformed." };
      }
      rows = parsed.data.length - 1;
    } else {
      let value: unknown;
      try { value = JSON.parse(text); } catch { return { file, issue: "The saved file isn't valid JSON." }; }
      if (Array.isArray(value)) rows = value.length;
    }
    if (typeof claims?.bytes === "number" && claims.bytes !== bytes.length) return { file, issue: "The saved byte count differs from the reply." };
    if (typeof claims?.sha256 === "string" && claims.sha256.toLowerCase() !== file.sha256) return { file, issue: "The saved checksum differs from the reply." };
    if (typeof claims?.content === "string" && !bytes.equals(Buffer.from(claims.content))) return { file, issue: "The saved contents differ from the reply." };
    if (typeof claims?.rows === "number" && rows !== undefined && claims.rows !== rows) return { file, issue: "The saved row count differs from the reply." };
    return { file, rows };
  } catch {
    return unavailable;
  }
}
