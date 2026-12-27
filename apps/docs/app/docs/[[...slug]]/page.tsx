import { getPageImageUrl, getPageMarkdownUrl, pageFile, source } from '@/lib/source';
import { DocsBody, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/notebook/page';
import { notFound } from 'next/navigation';
import { hue, Maus } from '@/components/face';
import { getMDXComponents } from '@/components/mdx';
import { PageLinks } from '@/components/page-links';
import type { Metadata } from 'next';
import { createRelativeLink } from 'fumadocs-ui/mdx';
import { sectionOf } from '@/lib/sections';
import { appName, gitConfig } from '@/lib/shared';

export default async function Page(props: PageProps<'/docs/[[...slug]]'>) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;
  const home = page.slugs.length === 0;
  const section = sectionOf(page.slugs);
  const links = (
    <PageLinks
      markdownUrl={getPageMarkdownUrl(page).url}
      editUrl={`https://github.com/${gitConfig.user}/${gitConfig.repo}/blob/${gitConfig.branch}/apps/docs/content/docs/${pageFile(page)}`}
    />
  );

  return (
    <DocsPage
      toc={page.data.toc}
      full={page.data.full}
      breadcrumb={{ enabled: false }}
      tableOfContent={{ enabled: page.data.toc.length > 0, footer: links }}
      tableOfContentPopover={{ enabled: page.data.toc.length > 0 && !home }}
      footer={{ enabled: !home }}
      className="hued"
      style={hue(section?.hue ?? null)}
    >
      {home ? null : (
        <header className="mb-3">
          {section && page.slugs.length === 1 ? <Maus colour={section.hue ?? 'mausbot'} size={64} className="mb-3 -ms-1.5" /> : null}
          {section && page.slugs.length > 1 ? <p className="mb-3 flex items-center gap-2 text-[0.88rem] font-medium text-hue-text"><Maus colour={section.hue ?? 'mausbot'} size={26} /> {section.name}</p> : null}
          <DocsTitle className="text-[2.15rem] leading-[1.15] tracking-[-0.026em]">{page.data.title}</DocsTitle>
          {page.data.description ? <p className="mt-3 text-[1.12rem] leading-[1.55] text-ink-2">{page.data.description}</p> : null}
        </header>
      )}
      <DocsBody>
        <MDX components={getMDXComponents({ a: createRelativeLink(source, page) })} />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: PageProps<'/docs/[[...slug]]'>): Promise<Metadata> {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  return {
    title: page.slugs.length ? page.data.title : { absolute: appName },
    description: page.data.description,
    alternates: { canonical: page.url },
    openGraph: { images: getPageImageUrl(page).url },
  };
}
