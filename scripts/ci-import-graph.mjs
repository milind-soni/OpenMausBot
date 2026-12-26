import { readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// The repository's own import graph, read from the source text with no dependencies (ci-scope runs it before
// `pnpm install`). Relative imports, `@/` (the renderer's alias) included, that load code when run; `import type` loads
// nothing, except in the graph a typecheck follows (`types`), which also takes each module's declaration file. A path written beside the code counts too: `new URL("./file", import.meta.url)` and `join(ROOT, "server",
// "index.ts")` (ROOT the repository's root), a worker, a script started by path (a fixture that starts the server) or
// a file read.
const importPattern = (types) => new RegExp(String.raw`(?:^|[^\w$.])(?:import|export)\s+${types ? "" : String.raw`(?!type\b)`}(?:[^"'${"`"};]*?\sfrom\s*)?["']([^"']+)["']|(?:^|[^\w$.])(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)|new URL\(\s*["'](\.{1,2}\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)`, "gm");
const ROOT_PATH = /\b(?:join|resolve)\(\s*ROOT\s*,\s*((?:["'][^"'\n]+["']\s*,?\s*)+)\)/g;
export const CODE = /\.[cm]?[jt]sx?$/;

/** The import graph of the repository at `root`; every path in and out is relative to it, with forward slashes. With
 * `types`, the graph tsc follows: type-only imports too, and a JavaScript module's declaration file beside it. */
export function importGraph(root, { types = false, specifiers } = {}) {
  const IMPORT = importPattern(types);
  const toRelative = (file) => relative(root, file).split("\\").join("/");
  const known = new Map();
  const isFile = (path) => {
    if (!known.has(path)) known.set(path, statSync(path, { throwIfNoEntry: false })?.isFile() === true);
    return known.get(path);
  };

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
      const references = specifiers ? specifiers(file, text) : [...text.matchAll(IMPORT)].map(match => match[1] ?? match[2] ?? match[3]);
      const imported = references.flatMap((specifier) => {
        const target = resolveImport(path, specifier);
        if (!target) return [];
        const declaration = types ? target.replace(/\.([cm]?)js$/, ".d.$1ts") : target;
        return [toRelative(target), ...(declaration !== target && isFile(declaration) ? [toRelative(declaration)] : [])];
      });
      const named = specifiers ? [] : [...text.matchAll(ROOT_PATH)].flatMap((match) => {
        const target = join(root, ...[...match[1].matchAll(/["']([^"']+)["']/g)].map((segment) => segment[1]));
        return isFile(target) ? [toRelative(target)] : [];
      });
      importsOf.set(file, [...new Set([...imported, ...named])]);
    }
    return importsOf.get(file);
  }

  /** Every repository file the given files load, transitively, themselves included; a file in `stop` is included but
   * what it loads is not followed. */
  function closure(entries, { stop = new Set() } = {}) {
    const seen = new Set();
    const pending = [...entries];
    while (pending.length > 0) {
      const file = pending.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      if (!stop.has(file)) pending.push(...imports(file).filter((target) => !seen.has(target)));
    }
    return [...seen];
  }

  return { imports, closure };
}
