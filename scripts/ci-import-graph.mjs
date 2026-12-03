import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// The repository's own import graph, read from the source text with no dependencies (ci-scope runs it before
// `pnpm install`). Relative imports, `@/` (the renderer's alias) included, that load code when run; `import type` loads
// nothing. A path written beside the code counts too: `new URL("./file", import.meta.url)` and `join(ROOT, "server",
// "index.ts")` (ROOT the repository's root), a worker, a script started by path (a fixture that starts the server) or
// a file read.
const IMPORT = /(?:^|[^\w$.])(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s*)?["']([^"']+)["']|(?:^|[^\w$.])(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)|new URL\(\s*["'](\.{1,2}\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/gm;
const ROOT_PATH = /\b(?:join|resolve)\(\s*ROOT\s*,\s*((?:["'][^"'\n]+["']\s*,?\s*)+)\)/g;
export const CODE = /\.[cm]?[jt]sx?$/;

/** The import graph of the repository at `root`; every path in and out is relative to it, with forward slashes. */
export function importGraph(root) {
  const toRelative = (file) => relative(root, file).split("\\").join("/");
  const isFile = (path) => existsSync(path) && statSync(path).isFile();

  function resolveImport(from, specifier) {
    const base = (specifier.startsWith("@/") ? join(root, "src", specifier.slice(2)) : specifier.startsWith(".") ? resolve(dirname(from), specifier) : null)
      ?.replace(/\?.*$/, "");
    if (!base) return null;
    const candidates = [base, base.replace(/\.js$/, ".ts"), ...["ts", "tsx", "mjs", "cjs", "js"].map((extension) => `${base}.${extension}`),
      ...["ts", "tsx", "js"].map((extension) => join(base, `index.${extension}`))];
    return candidates.find(isFile) ?? null;
  }

  const importsOf = new Map();
  /** The repository files one file loads directly. */
  function imports(file) {
    const path = join(root, file);
    if (!importsOf.has(file)) {
      const text = CODE.test(file) && isFile(path) ? readFileSync(path, "utf8") : "";
      const imported = [...text.matchAll(IMPORT)].flatMap((match) => {
        const target = resolveImport(path, match[1] ?? match[2] ?? match[3]);
        return target ? [toRelative(target)] : [];
      });
      const named = [...text.matchAll(ROOT_PATH)].flatMap((match) => {
        const target = join(root, ...[...match[1].matchAll(/["']([^"']+)["']/g)].map((segment) => segment[1]));
        return isFile(target) ? [toRelative(target)] : [];
      });
      importsOf.set(file, [...new Set([...imported, ...named])]);
    }
    return importsOf.get(file);
  }

  /** Every repository file the given files load, transitively, themselves included. */
  function closure(entries) {
    const seen = new Set();
    const pending = [...entries];
    while (pending.length > 0) {
      const file = pending.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      pending.push(...imports(file).filter((target) => !seen.has(target)));
    }
    return [...seen];
  }

  return { imports, closure };
}
