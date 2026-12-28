import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { notFound } from 'next/navigation';
import { ImageResponse } from 'next/og';
import type { Hue } from '@/components/face';
import { sectionOf } from '@/lib/sections';
import { getPageImageUrl, source } from '@/lib/source';

export const revalidate = false;

/** The ground behind each colour's maus: its light tint from global.css, which this renderer can't mix. */
const GROUND: Record<Hue | 'mausbot', string> = {
  green: '#e3f3ea', blue: '#e3eefe', red: '#fce6e7', orange: '#feeee0', purple: '#ede6f8', cyan: '#dff4fa', pink: '#fbe6ef', yellow: '#fbf3df', teal: '#dff3f0', coral: '#fee9e5', mausbot: '#f1f1f2',
};
const ROW: Hue[] = ['red', 'orange', 'yellow', 'green', 'teal', 'cyan', 'blue', 'purple', 'pink', 'coral'];
/** PNGs, since this renderer draws no WebP. */
const face = async (colour: Hue | 'mausbot') => `data:image/png;base64,${(await readFile(join(process.cwd(), 'app/og/faces', `${colour}.png`))).toString('base64')}`;

export async function GET(_req: Request, { params }: RouteContext<'/og/docs/[...slug]'>) {
  const { slug } = await params;
  const page = source.getPage(slug.slice(0, -1));
  if (!page) notFound();
  const { title, description } = page.data;
  const section = sectionOf(page.slugs);
  const colour = section?.hue ?? 'mausbot';
  const [maus, steel, ...row] = await Promise.all([face(colour), face('mausbot'), ...ROW.map(face)]);

  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '60px 72px', background: GROUND[colour], color: '#0b0b0c' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, fontSize: 34 }}>
          <img src={steel} width={64} height={64} alt="" />
          MausBot
          <span style={{ color: '#5a5a5d' }}>{section?.name ?? 'Docs'}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 40 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 24, width: 730 }}>
            <div style={{ fontSize: title.length > 24 ? 72 : 88, lineHeight: 1.05, letterSpacing: '-0.04em' }}>{title}</div>
            <div style={{ fontSize: 33, lineHeight: 1.4, color: '#4a4a4d' }}>{description}</div>
          </div>
          <img src={maus} width={290} height={290} alt="" />
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          {row.map((one, index) => <img key={ROW[index]} src={one} width={46} height={46} alt="" />)}
        </div>
      </div>
    ),
    { width: 1200, height: 630 },
  );
}

export function generateStaticParams() {
  return source.getPages().map((page) => ({
    lang: page.locale,
    slug: getPageImageUrl(page).segments,
  }));
}
