import { loader } from 'fumadocs-core/source';
import { createElement } from 'react';
import { Maus } from '@/components/face';
import { plain } from './markdown';
import { sectionOf } from './sections';
import { docsContentRoute, docsImageRoute, docsRoute } from './shared';
import { defineDocs } from 'fumadocs-mdx/macro';
import { metaSchema, pageSchema } from 'fumadocs-core/source/schema';

const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    schema: pageSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: metaSchema,
  },
});

/** Folders that are a tab of their own. Every other page is the Guide's, whose tab needs a folder the disk doesn't have. */
const TABS = ['examples', 'teams', 'self-hosting', 'developers'];
const GUIDE = '(guide)';
const written = docs.toFumadocsSource();
const files = written.files.map((file) => (TABS.includes(file.path.split('/')[0]) ? file : { ...file, path: `${GUIDE}/${file.path}` }));

/** The maus beside a part of the Guide, and beside each example, in its colour. */
function maus(path: string) {
  const [folder, page] = path.replace(`${GUIDE}/`, '').replace(/(\/?index)?\.mdx$/, '').split('/');
  if (page && folder !== 'examples') return undefined;
  const section = sectionOf([folder, page]);
  return !folder || section ? createElement(Maus, { colour: section?.hue ?? 'mausbot', size: 20 }) : undefined;
}

export const source = loader({
  baseUrl: docsRoute,
  source: { ...written, files: [...files, { type: 'meta', path: 'meta.json', data: { pages: [GUIDE, ...TABS] } }] } as typeof written,
  pageTree: {
    transformers: [{
      file: (node, path) => ({ ...node, icon: path ? maus(path) : undefined }),
      folder: (node, path) => ({ ...node, icon: path.startsWith(`${GUIDE}/`) ? maus(path) : undefined }),
    }],
  },
});

type Page = (typeof source)['$inferPage'];

/** The page's file under content/docs. */
export const pageFile = (page: Page) => page.path.replace(`${GUIDE}/`, '');

export function getPageImageUrl(page: Page) {
  const segments = [...page.slugs, 'image.png'];
  return {
    segments,
    url: '/' + [page.locale, ...docsImageRoute.split('/'), ...segments].filter(Boolean).join('/'),
  };
}

export function getPageMarkdownUrl(page: Page) {
  const segments = [...page.slugs, 'content.md'];
  return {
    segments,
    url: '/' + [page.locale, ...docsContentRoute.split('/'), ...segments].filter(Boolean).join('/'),
  };
}

export async function getLLMText(page: Page) {
  const text = plain(await page.data.getText('processed'));
  return `# ${page.data.title} (${page.url})\n\n${page.data.description ? `${page.data.description}\n\n` : ''}${text}`;
}
