// The app's page for the studios, built once and served to each with its own server behind /api.
// The dev server hands a browser over a thousand separate files a page; this takes a second or two even on a busy computer.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, preview } from 'vite';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const DIST = join(ROOT, '.omb-scratch/studio-app');
const PAGE = 'apps/docs/scripts/studio/page.html';
/** The page's own module. Pictures import it again, with a query, to start the app a second time in the same tab. */
const ENTRY = '/scripts/testing/threads-preview.tsx';

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
const source = () => createHash('sha1').update(git('rev-parse', 'HEAD') + git('diff', 'HEAD', '--', '.', ':!apps', ':!docs')).digest('hex');
const manifest = () => JSON.parse(readFileSync(join(DIST, '.vite/manifest.json'), 'utf8'));

/** Builds the page and the repo's own preview pages, unless the copy on disk is of this source. */
export async function buildApp() {
  const now = source(), stamp = join(DIST, 'source.txt');
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === now) return false;
  const made = `${DIST}-${process.pid}`;
  const previews = readdirSync(ROOT).filter((name) => name.endsWith('-preview.html'));
  await build({
    root: ROOT, logLevel: 'error',
    build: {
      outDir: made, emptyOutDir: true, manifest: true, reportCompressedSize: false,
      rollupOptions: { input: { page: join(ROOT, PAGE), ...Object.fromEntries(previews.map((name) => [name.slice(0, -5), join(ROOT, name)])) }, output: { experimentalMinChunkSize: 0 } },
    },
  });
  writeFileSync(join(made, 'source.txt'), now);
  rmSync(DIST, { recursive: true, force: true });
  renameSync(made, DIST);
  return true;
}

export async function serveApp({ api, route = '/__docs.html' }) {
  await buildApp();
  const entry = `/${manifest()[PAGE].file}`;
  const server = await preview({
    root: ROOT, logLevel: 'error', build: { outDir: DIST },
    preview: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: api, ws: true }, '/.well-known/openmausbot/environment': { target: api } } },
    plugins: [{
      name: 'studio-page',
      configurePreviewServer: ({ middlewares }) => void middlewares.use((req, res, next) => {
        const { pathname, search } = new URL(req.url, 'http://studio');
        if (pathname === route) req.url = `/${PAGE}${search}`;
        if (pathname !== ENTRY) return next();
        res.setHeader('content-type', 'text/javascript');
        res.end(`import ${JSON.stringify(entry + search)};`);
      }),
    }],
  });
  const { port } = server.httpServer.address();
  return { page: `http://127.0.0.1:${port}${route}`, close: () => new Promise((done) => { server.httpServer.close(done); server.httpServer.closeAllConnections?.(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log((await buildApp()) ? 'built' : 'already built');
