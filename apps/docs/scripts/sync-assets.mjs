// Copies the site's pictures, clips and icons into public/. Their home is docs/screenshots/site, made by scripts/studio.
import { cp, copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const from = at('../../../docs/screenshots/site/'), to = at('../public/screenshots/site/');

await mkdir(to, { recursive: true });
await cp(from, to, { recursive: true, filter: (path) => !path.endsWith('.DS_Store') });
const kept = new Set(await readdir(from, { recursive: true }));
for (const name of await readdir(to, { recursive: true })) if (!kept.has(name)) await rm(join(to, name), { recursive: true, force: true });
for (const icon of ['app-icon.svg', 'apple-touch-icon.png']) await copyFile(at(`../../../public/${icon}`), at(`../public/${icon}`));
