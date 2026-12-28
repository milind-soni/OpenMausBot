// The one Vite preview every verify-* fixture mounts: an isolated page for a
// single entry module whose /api calls reach only the disposable fake-engine
// server. vite.config.ts is inherited on purpose (react, tailwind, the @ alias)
// so the page renders exactly what the app renders; only the host, the port
// and the /api target are pinned here.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, createServer, preview, type Connect, type Manifest, type Plugin } from "vite";
import { removeTempDir } from "../../server/testing/cleanup.ts";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface PreviewRoute {
  /** Pathname to answer (the query string is ignored); a RegExp hands its match to the handler. */
  path: string | RegExp;
  /** Restrict to one HTTP method; any method when omitted. */
  method?: string;
  handler: (req: IncomingMessage, res: ServerResponse, match: RegExpExecArray | null) => void | Promise<void>;
}

export interface PreviewOptions {
  /** Root-relative URL of the module the page loads, e.g. "/scripts/testing/x.tsx". */
  entry: string;
  /** Pathname the isolated page is served at, e.g. "/__x.html". */
  route: string;
  title: string;
  /** Fixture-only endpoints beside the page: test pages, drift triggers, captured requests. */
  extraRoutes?: PreviewRoute[];
  /** Content of the viewport meta tag. */
  viewport?: string;
  /** Vite's log level. Its default prints port and dependency notes on stdout,
   * ahead of anything the fixture prints there. */
  logLevel?: "info" | "warn" | "error" | "silent";
  /** Set on every request the page sends the fixture, e.g. a Cloud home's edge headers and a paired device's token. */
  proxyHeaders?: Record<string, string>;
}

export interface MountedPreview {
  previewUrl: string;
  close(): Promise<void>;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

const matchRoute = (route: PreviewRoute, pathname: string, method: string | undefined) => {
  if (route.method !== undefined && route.method !== method) return undefined;
  if (typeof route.path === "string") return route.path === pathname ? { match: null } : undefined;
  const match = route.path.exec(pathname);
  return match ? { match } : undefined;
};

const pageHtml = (title: string, viewport: string, head: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="${escapeHtml(viewport)}"><title>${escapeHtml(title)}</title></head><body><div id="root"></div>${head}</body></html>`;

const moduleScript = (url: string) => `<script type="module" src="${escapeHtml(url)}"></script>`;

/** Bundle the preview entries once into `outDir`. A run that then sets OMB_PREVIEW_BUNDLE to it serves those entries
 * from the bundle, so a page is a few files rather than every module of the app, transformed again for each launch.
 * It keeps what a dev server's page has: development React and `import.meta.env.DEV`. */
export async function bundlePreviews(entries: string[], outDir: string): Promise<void> {
  process.env.NODE_ENV = "development";
  await build({
    root: REPO_ROOT, mode: "development", logLevel: "warn",
    build: {
      outDir, emptyOutDir: true, manifest: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: Infinity,
    },
    // Vite merges an inline `input` into vite.config.ts's, which would bundle the app's own pages as well.
    plugins: [{ name: "only-these-entries", options: (options) => ({ ...options, input: entries.map((entry) => join(REPO_ROOT, entry)) }) }],
  });
}

/** The bundled page's tags for `entry`, or undefined where this run has no bundle of it. */
function bundledTags(entry: string): string | undefined {
  const outDir = process.env.OMB_PREVIEW_BUNDLE;
  const file = outDir && join(outDir, ".vite", "manifest.json");
  if (!file || !existsSync(file)) return undefined;
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  const key = entry.replace(/^\//, "");
  if (!manifest[key]?.isEntry) return undefined;
  const styles = new Set<string>();
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const next of manifest[name]!.imports ?? []) visit(next);
    for (const style of manifest[name]!.css ?? []) styles.add(style);
  };
  visit(key);
  return [...styles].map((style) => `<link rel="stylesheet" href="/${escapeHtml(style)}">`).join("") + moduleScript(`/${manifest[key]!.file}`);
}

/** Serve `entry` in an isolated page whose /api requests are proxied to `fixture`. */
export async function mountPreview(
  fixture: { info: { url: string } },
  options: PreviewOptions,
): Promise<MountedPreview> {
  const { entry, route, title, extraRoutes = [], viewport = "width=device-width, initial-scale=1", logLevel, proxyHeaders } = options;
  const tags = bundledTags(entry);
  const target = { target: fixture.info.url, ...(proxyHeaders ? { headers: proxyHeaders } : {}) };
  const listen = { host: "127.0.0.1", port: 0, proxy: { "/api": { ...target, ws: true }, "/.well-known/openmausbot/environment": target } };
  const serve = (html: () => string | Promise<string>): Connect.NextHandleFunction => (req, res, next) => {
    const pathname = (req.url ?? "").split("?")[0]!;
    if (pathname === route) {
      void Promise.resolve().then(html)
        .then((text) => { res.setHeader("content-type", "text/html"); res.end(text); })
        .catch(next);
      return;
    }
    for (const extra of extraRoutes) {
      const hit = matchRoute(extra, pathname, req.method);
      if (!hit) continue;
      void Promise.resolve().then(() => extra.handler(req, res, hit.match)).catch(next);
      return;
    }
    next();
  };
  const page = pageHtml(title, viewport, tags ?? moduleScript(entry));
  const isolated: Plugin = {
    name: "isolated-preview",
    configureServer: (server) => void server.middlewares.use(serve(() => server.transformIndexHtml(route, page))),
    configurePreviewServer: (server) => void server.middlewares.use(serve(() => page)),
  };
  const cacheRoot = await mkdtemp(join(tmpdir(), "omb-preview-vite-"));
  const shared = { root: REPO_ROOT, ...(logLevel ? { logLevel } : {}), plugins: [isolated] };
  const start = async () => {
    if (tags !== undefined) return preview({ ...shared, build: { outDir: process.env.OMB_PREVIEW_BUNDLE! }, preview: listen });
    const server = await createServer({
      ...shared,
      // The React plugin excludes node_modules from Babel transforms.
      cacheDir: join(cacheRoot, "node_modules", ".vite"),
      // A worktree's node_modules may be a link to another checkout's: its files (the fonts) are served from there.
      server: { ...listen, fs: { allow: [REPO_ROOT, realpathSync(join(REPO_ROOT, "node_modules"))] } },
    });
    return server.listen().catch(async (error: unknown) => { await server.close(); throw error; });
  };
  // Vite 7 exits the process itself on SIGTERM, before the launcher can close its browser and server.
  const signalListeners = process.listeners("SIGTERM");
  const ui = await start().catch(async (error: unknown) => { await removeTempDir(cacheRoot); throw error; });
  for (const listener of process.listeners("SIGTERM")) {
    if (!signalListeners.includes(listener)) process.off("SIGTERM", listener);
  }
  const close = async () => {
    try { await ui.close(); }
    finally { await removeTempDir(cacheRoot); }
  };
  const base = ui.resolvedUrls?.local[0];
  if (!base) {
    await close();
    throw new Error("the preview server did not report a local URL");
  }
  return { previewUrl: new URL(route, base).href, close };
}

/** Resolve on the first SIGINT or SIGTERM: the "print the URL and wait" ending. */
export function parkUntilSignal(): Promise<void> {
  return new Promise<void>((resolve) => {
    const settle = () => {
      process.off("SIGINT", settle);
      process.off("SIGTERM", settle);
      resolve();
    };
    process.once("SIGINT", settle);
    process.once("SIGTERM", settle);
  });
}

export interface FixtureApiOptions {
  /** Sent with every call; `origin: fixture.info.url` marks a request as the app's own. */
  headers?: Record<string, string>;
  /** Sees every call that succeeded, e.g. to record mutation evidence. */
  observe?: (call: { method: string; path: string; status: number }) => void;
}

/** JSON fetch against the fixture server; a non-2xx status throws with the body. */
export function fixtureApi(baseUrl: string, options: FixtureApiOptions = {}) {
  return async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers: { "content-type": "application/json", ...options.headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(result)}`);
    options.observe?.({ method, path, status: response.status });
    return result;
  };
}
