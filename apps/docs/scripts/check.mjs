// Checks the pages against the site and the app: node scripts/check.mjs [part of a path]   (from apps/docs; --labels lists every word to look at)
// Fails on a link, heading, picture or old address that does not exist. Bold words are button and page names, so any that the app does not have are listed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const CONTENT = join(ROOT, 'content/docs');
const args = process.argv.slice(2);
const labels = args.includes('--labels');
const only = args.find((arg) => !arg.startsWith('--')) ?? '';

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith('.mdx') ? [join(dir, entry.name)] : []));
const slug = (heading) => heading.toLowerCase().replace(/`|\*\*|\[([^\]]*)\]\([^)]*\)/g, '$1').trim().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const noCode = (text) => text.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ' '));

const pages = new Map(walk(CONTENT).map((file) => {
  const path = relative(CONTENT, file).split('\\').join('/');
  const text = readFileSync(file, 'utf8');
  const route = `/docs/${path.replace(/(?:^|\/)index\.mdx$|\.mdx$/, '')}`.replace(/\/$/, '');
  const seen = new Map();
  const anchors = new Set([...noCode(text).matchAll(/^#{2,6} (.+)$/gm)].map(([, heading]) => {
    const own = /\[#([^\]]+)\]\s*$/.exec(heading);
    if (own) return own[1];
    const base = slug(heading), times = seen.get(base) ?? 0;
    seen.set(base, times + 1);
    return times ? `${base}-${times}` : base;
  }));
  return [route, { path, text, anchors }];
}));

const shots = JSON.parse(readFileSync(join(ROOT, 'content/shots.json'), 'utf8'));
const app = Object.values(JSON.parse(readFileSync(join(REPO, 'src/locales/en.json'), 'utf8'))).filter((value) => typeof value === 'string');
const shapes = new Set(app.map((value) => value.replace(/\{[^}]+\}/g, '…').toLowerCase().replace(/[.:…?!]+$/, '').trim()));
const templates = app.filter((value) => /\{[^}]+\}/.test(value) && value.replace(/\{[^}]+\}/g, '').trim().length > 3)
  .map((value) => new RegExp(`^${value.split(/\{[^}]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.{1,40}?')}$`, 'i'));
const inApp = (label) => { const plain = label.replace(/’/g, "'").toLowerCase().replace(/[.:…?!]+$/, '').trim(); return shapes.has(plain) || templates.some((shape) => shape.test(label.replace(/’/g, "'"))); };

let problems = 0, words = 0;
const say = (path, text) => { problems += 1; console.log(`✗ ${path}: ${text}`); };
const unknown = new Map(), pending = new Map();
for (const { path, text, anchors } of pages.values()) {
  if (!path.includes(only)) continue;
  const body = text.replace(/^---[\s\S]*?\n---\n/, '');
  const count = body.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  words += count;
  if (labels || only) console.log(`  ${String(count).padStart(5)} words  ${path}`);
  if (/^(?:TO WRITE)$/m.test(body)) { say(path, 'not written yet'); continue; }
  for (const [, link] of noCode(body).matchAll(/(?:\]\(|href=")(\/docs[^)"\s]*|#[^)"\s]+)/g)) {
    const [to, anchor] = link.split('#');
    const target = to ? pages.get(to.replace(/\/$/, '')) : { anchors };
    if (!target) say(path, `links to ${to}, which is not a page`);
    else if (anchor && !target.anchors.has(anchor)) say(path, `links to ${link}, which has no such heading`);
  }
  for (const [, link] of noCode(body).matchAll(/\]\((?!\/docs|#|https?:|mailto:|\/)([^)\s]+)/g)) say(path, `"${link}" is a relative link: write /docs/…`);
  for (const [, kind, name] of body.matchAll(/<(Shot|Clip) name="([^"]+)"/g)) {
    if (!shots[name]) pending.set(name, [...(pending.get(name) ?? []), path]);
    else for (const file of kind === 'Clip' ? ['light.mp4', 'dark.mp4'] : ['light.webp', 'dark.webp']) if (!existsSync(join(REPO, 'docs/screenshots/site', `${name}-${file}`))) say(path, `${name}-${file} is missing`);
  }
  for (const [, label] of noCode(body).replace(/`[^`\n]*`/g, '').matchAll(/\*\*([^*\n]+)\*\*/g)) if (!label.split(' → ').every(inApp)) unknown.set(label, [...(unknown.get(label) ?? []), path]);
}
if (pending.size) { console.log(`\nPictures still to take (${pending.size}):`); for (const [name, where] of pending) console.log(`  ${name}  ← ${where.join(', ')}`); }
if ((labels || only) && unknown.size) { console.log(`\nBold words the app does not use (fine for the site's own names, wrong for a button):`); for (const [label, where] of unknown) console.log(`  ${label}  ← ${[...new Set(where)].join(', ')}`); }
console.log(`\n${pages.size} pages${only ? '' : `, ${words} words`}. ${problems ? `${problems} to fix.` : 'Every link and picture resolves.'}`);
process.exitCode = problems || pending.size ? 1 : 0;
