// Which file of the built page each module goes into.
import type { Plugin, Rollup } from "vite";

import { ENTRY_PAGES } from "../shared/entry-pages.ts";

type ModuleInfo = (id: string) => Rollup.ModuleInfo | null;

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
/** Lists of all that the app opens on demand. A small page has them whole and draws next to nothing of them. */
const APP_LISTS = /[\\/]src[\\/]components[\\/]lazy-[a-z]+\.tsx$/;

const isAt = (id: string, path: string) => id.replaceAll("\\", "/").endsWith(`/${path}`);

/** A module the build leaves out loads nothing, unless it passes on what others import through it. */
const loads = ({ isIncluded, exportedBindings }: Rollup.ModuleInfo) => isIncluded !== false || Object.keys(exportedBindings ?? {}).some((from) => from !== ".");

function follow(roots: readonly string[], info: ModuleInfo, next: (module: Rollup.ModuleInfo) => readonly string[]): Set<string> {
  const seen = new Set<string>(), left = [...roots];
  for (let id = left.pop(); id !== undefined; id = left.pop()) {
    const module = info(id);
    if (seen.has(id) || !module || !loads(module)) continue;
    seen.add(id);
    left.push(...next(module));
  }
  return seen;
}
const loadedWith = (roots: readonly string[], info: ModuleInfo) => follow(roots, info, (module) => module.importedIds);

/** What the built page opens with, by the module each start begins at. A crash report names a file by this name. */
export interface PageStarts { app: Record<string, string>; pages: Record<string, string> }
export const PAGE_STARTS: PageStarts = {
  app: { App: "src/App.tsx" },
  /** Pages that begin without the app. */
  pages: Object.fromEntries(["index", ...ENTRY_PAGES].map((page) => [page, `${page}.html`])),
};

interface Start { name: string; modules: Set<string>; /** What a page without the app opens later. */ later: Set<string> }

/** Null in a build of other pages. */
function startsOf({ app, pages }: PageStarts, ids: readonly string[], info: ModuleInfo): { appRoots: Set<string>; starts: Start[]; opens: (id: string) => string[] } | null {
  const rootsAt = (path: string) => ids.filter((id) => isAt(id, path));
  const appRoots = new Set(Object.values(app).flatMap(rootsAt));
  const opens = (id: string) => (APP_LISTS.test(id) ? [] : info(id)!.dynamicallyImportedIds.filter((part) => !appRoots.has(part)));
  const withoutApp = Object.entries(pages).map(([name, path]): Start => {
    const modules = loadedWith(rootsAt(path), info);
    return { name, modules, later: follow([...modules].flatMap(opens), info, (module) => [...module.importedIds, ...opens(module.id)]) };
  });
  const apart = new Set(withoutApp.flatMap(({ later }) => [...later]));
  const starts = [...Object.entries(app).map(([name, path]): Start => ({ name, modules: withSmallShared(loadedWith(rootsAt(path), info), apart, info), later: new Set() })), ...withoutApp];
  return starts.every(({ modules }) => modules.size > 0) ? { appRoots, starts, opens } : null;
}

const SMALL = 20_000;
/** The app's start with the small pieces that several of its on-demand parts share: as files of their own, one settings
 * page would ask for thirty. Those `apart` are also opened without the app. */
function withSmallShared(start: Set<string>, apart: Set<string>, info: ModuleInfo): Set<string> {
  const own = (id: string) => !id.includes("node_modules");
  const everything = follow([...start], info, (module) => [...module.importedIds, ...(own(module.id) ? module.dynamicallyImportedIds.filter(own) : [])]);
  const parts = new Set([...everything].filter(own).flatMap((id) => info(id)!.dynamicallyImportedIds.filter((part) => own(part) && !start.has(part))));
  const usedBy = new Map<string, string[]>();
  for (const part of parts) for (const id of loadedWith([part], info)) if (!start.has(id) && !apart.has(id) && !parts.has(id)) usedBy.set(id, [...(usedBy.get(id) ?? []), part]);
  const pieces = Map.groupBy([...usedBy.keys()].filter((id) => usedBy.get(id)!.length > 1), (id) => usedBy.get(id)!.join());
  const small = new Set([...pieces.values()].filter((piece) => piece.reduce((size, id) => size + (info(id)!.code?.length ?? 0), 0) < SMALL).flat());
  // A piece that needs a larger file stays with it: the start would load that file too.
  const needsMore = (id: string) => info(id)!.importedIds.some((next) => !start.has(next) && !small.has(next) && loadedWith([next], info).size > 0);
  for (let left = small.size + 1; small.size < left;) {
    left = small.size;
    for (const id of small) if (needsMore(id)) small.delete(id);
  }
  return start.union(small);
}

function plan(at: PageStarts, ids: readonly string[], info: ModuleInfo): Map<string, string> {
  const planned = new Map<string, string>();
  const put = (id: string, file: string) => { if (!planned.has(id)) planned.set(id, file); };
  for (const id of ids) if (isAt(id, ENGLISH)) put(id, "locale-en");
  // With all it needs, or its file and a file of the app would import each other.
  const putLibraries = (libraries: typeof LIBRARIES) => { for (const [file, packages] of libraries) for (const id of loadedWith(ids.filter((id) => packages.test(id)), info)) put(id, file); };
  putLibraries(LIBRARIES);
  const starts = startsOf(at, ids, info)?.starts ?? [];
  const names = (some: Start[]) => some.map(({ name }) => name).join("-");
  for (const id of new Set(starts.flatMap(({ modules }) => [...modules]))) {
    const later = names(starts.filter((start) => start.later.has(id) && !start.modules.has(id)));
    put(id, names(starts.filter(({ modules }) => modules.has(id))) + (later && `-for-${later}`));
  }
  putLibraries(LAZY_LIBRARIES);
  return planned;
}

/** What pages without the app open, now or later, whose files bring the app along. */
function partsWithTheApp(at: PageStarts, bundle: Rollup.OutputBundle, ids: readonly string[], info: ModuleInfo): string[] {
  const found = startsOf(at, ids, info);
  if (!found) return [];
  const fileOf = new Map(Object.values(bundle).flatMap((file) => (file.type === "chunk" ? file.moduleIds.map((id) => [id, file.fileName] as const) : [])));
  const bringsApp = (id: string) => {
    const files = new Set([fileOf.get(id)]);
    for (const name of files) {
      const file = name && bundle[name];
      if (!file || file.type !== "chunk") continue;
      if (file.moduleIds.some((module) => found.appRoots.has(module))) return true;
      for (const next of file.imports) files.add(next);
    }
    return false;
  };
  return Object.entries(at.pages).flatMap(([name, path]) => {
    const { modules, later } = found.starts.find((start) => start.name === name)!;
    const opened = new Set([...ids.filter((id) => isAt(id, path)), ...[...modules, ...later].flatMap(found.opens)]);
    return [...opened].filter(bringsApp).map((id) => `${name}: ${id}`);
  });
}

/**
 * Everything a start needs comes in a few files: one for each set of starts that load the same modules at once. Over
 * HTTP/1.1 a browser asks a server for six files at a time, so a hundred small ones are a queue of round trips.
 * What a page without the app opens later has files apart from the app's own, and the build fails if it loads the app.
 */
export function pageFiles(at = PAGE_STARTS): Plugin {
  return {
    name: "page-files",
    apply: "build",
    outputOptions(options) {
      let planned: Map<string, string> | undefined;
      return {
        ...options,
        manualChunks: (id, { getModuleIds, getModuleInfo }) => (planned ??= plan(at, [...getModuleIds()], getModuleInfo)).get(id),
        // Rollup otherwise adds to a file whatever its modules import, used or not.
        onlyExplicitManualChunks: true,
      };
    },
    generateBundle(_options, bundle) {
      const parts = partsWithTheApp(at, bundle, [...this.getModuleIds()], (id) => this.getModuleInfo(id));
      if (parts.length) this.error(`These open without the app, but their files load it:\n${parts.join("\n")}`);
    },
  };
}
