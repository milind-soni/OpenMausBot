import type { ReactNode } from 'react';
import shots from '@/content/shots.json';
import { Clip as ClipPlayer } from './clip';
import { Zoom } from './zoom';

type Picture = { w: number; h: number; kind: 'window' | 'piece'; clip?: boolean };
const PICTURES = shots as Record<string, Picture>;
const src = (name: string, look: string, type: string) => `/screenshots/site/${name}-${look}.${type}`;

function Missing({ name, alt }: { name: string; alt: string }) {
  if (process.env.NODE_ENV === 'production' && !process.env.DOCS_DRAFT) throw new Error(`No picture called "${name}" in content/shots.json`);
  return (
    <div className="not-prose my-7 grid min-h-52 place-items-center rounded-2xl border border-dashed border-line-strong p-8 text-center text-sm text-ink-3">
      <span>
        <b className="block font-medium text-ink-2">{name}</b>
        {alt}
      </span>
    </div>
  );
}

/** A picture of the app, in the reader's light or dark look. `name` is an entry of content/shots.json (scripts/studio makes both). */
export function Shot({ name, alt, caption }: { name: string; alt: string; caption?: ReactNode }) {
  const picture = PICTURES[name];
  if (!picture) return <Missing name={name} alt={alt} />;
  const looks = [['light', 'dark:hidden'], ['dark', 'hidden dark:block']] as const;
  return (
    <figure className="shot not-prose" data-kind={picture.kind}>
      <Zoom
        label={alt}
        large={looks.map(([look, when]) => (
          <img key={look} src={src(name, look, 'webp')} alt={alt} width={picture.w * 2} height={picture.h * 2} loading="lazy" className={when} />
        ))}
      >
        {looks.map(([look, when]) => (
          <img key={look} src={src(name, look, 'webp')} alt={alt} width={picture.w} height={picture.h} loading="lazy" decoding="async" className={`shot-lift ${when}`} />
        ))}
      </Zoom>
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}

/** A short silent recording of the app that loops while it is on screen. */
export function Clip({ name, alt, caption }: { name: string; alt: string; caption?: ReactNode }) {
  const picture = PICTURES[name];
  if (!picture?.clip) return <Missing name={name} alt={alt} />;
  return (
    <figure className="shot not-prose" data-kind={picture.kind}>
      <ClipPlayer name={name} alt={alt} width={picture.w} height={picture.h} />
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}
