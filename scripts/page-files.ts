// Which file of the built page each module goes into.
import type { Rollup } from "vite";

import { ENTRY_PAGES } from "../shared/entry-pages.ts";

type ModuleInfo = Parameters<Rollup.GetManualChunk>[1]["getModuleInfo"];

const LIBRARIES: ReadonlyArray<readonly [file: string, packages: RegExp]> = [
  ["vendor-react", /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/],
  ["vendor-icons", /[\\/]node_modules[\\/]lucide-react[\\/]/],
  ["vendor-markdown", /[\\/]node_modules[\\/](react-markdown|unified|vfile)[\\/]/],
];
/** Loaded only when a page of the app needs them. */
const LAZY_LIBRARIES: ReadonlyArray<readonly [file: string, packages: RegExp]> = [
  ["vendor-ag-grid", /[\\/]node_modules[\\/]ag-grid-(community|react)[\\/]/],
  ["vendor-codemirror", /[\\/]node_modules[\\/](codemirror|@codemirror|@lezer)[\\/]/],
  ["vendor-novnc", /[\\/]node_modules[\\/]@novnc[\\/]/],
];
const ENGLISH = "src/locales/en.json";

const isAt = (id: string, path: string) => id.replaceAll("\\", "/").endsWith(`/${path}`);

/** A module the build leaves out loads nothing, unless it passes on what others import through it. */
const loads = ({ isIncluded, exportedBindings }: Rollup.ModuleInfo) => isIncluded !== false || Object.keys(exportedBindings ?? {}).some((from) => from !== ".");

function loadedWith(roots: readonly string[], info: ModuleInfo): Set<string> {
  const seen = new Set<string>(), next = [...roots];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    const module = info(id);
    if (seen.has(id) || !module || !loads(module)) continue;
    seen.add(id);
    next.push(...module.importedIds);
  }
  return seen;
}

/** What the built app opens with, by the module each start begins at. A crash report names a file by this name. */
export const PAGE_STARTS: Readonly<Record<string, string>> = {
  App: "src/App.tsx",
  ...Object.fromEntries(["index", ...ENTRY_PAGES].map((page) => [page, `${page}.html`])),
};

/**
 * Everything a start needs comes in a few files: one for each set of `starts` that load the same modules at once. Over
 * HTTP/1.1 a browser asks a server for six files at a time, so a hundred small ones are a queue of round trips.
 * A build without all the starts is of other pages: only its libraries get files of their own.
 */
export function pageFiles(starts = PAGE_STARTS): Pick<Rollup.OutputOptions, "manualChunks" | "onlyExplicitManualChunks"> {
  let files: Map<string, string> | undefined;
  const plan = (ids: readonly string[], info: ModuleInfo) => {
    const planned = new Map<string, string>();
    const put = (id: string, file: string) => { if (!planned.has(id)) planned.set(id, file); };
    for (const id of ids) if (isAt(id, ENGLISH)) put(id, "locale-en");
    // With all it needs, or its file and a file of the app would import each other.
    const putLibraries = (libraries: typeof LIBRARIES) => { for (const [file, packages] of libraries) for (const id of loadedWith(ids.filter((id) => packages.test(id)), info)) put(id, file); };
    putLibraries(LIBRARIES);
    const opened = Object.entries(starts).map(([name, path]) => ({ name, modules: loadedWith(ids.filter((id) => isAt(id, path)), info) }));
    if (opened.every(({ modules }) => modules.size > 0)) for (const id of new Set(opened.flatMap(({ modules }) => [...modules]))) put(id, opened.filter(({ modules }) => modules.has(id)).map(({ name }) => name).join("-"));
    putLibraries(LAZY_LIBRARIES);
    return planned;
  };
  return {
    manualChunks: (id, { getModuleIds, getModuleInfo }) => (files ??= plan([...getModuleIds()], getModuleInfo)).get(id),
    // Rollup otherwise adds to a file whatever its modules import, used or not.
    onlyExplicitManualChunks: true,
  };
}
