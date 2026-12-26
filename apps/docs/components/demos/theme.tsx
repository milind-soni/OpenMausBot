'use client';

import { useState } from 'react';
import shots from '@/content/shots.json';

type Look = { w: number; h: number; title: string; colors: string[] };
const ORDER = ['daylight', 'midnight', 'meadow', 'lagoon', 'linen', 'atelier', 'pop', 'graphite', 'dusk', 'foundry', 'aurora', 'halloween', 'diwali', 'christmas', 'christmas-day'];
const LOOKS = ORDER.map((id) => ({ id, ...(shots as unknown as Record<string, Look>)[`theme-${id}`] })).filter((look) => look.title);
const src = (id: string) => `/screenshots/site/theme-${id}.webp`;

/** The app in each look it comes with. */
export function ThemeDemo() {
  const [picked, pick] = useState<string>();
  const { w, h } = LOOKS[0];
  const alt = `The same chat in the ${LOOKS.find((look) => look.id === picked)?.title ?? 'default'} theme`;
  return (
    <div className="not-prose my-7" role="group" aria-label="Demo: the themes MausBot comes with">
      <div className="overflow-hidden rounded-[12px] shadow-[0_0_0_1px_var(--line),var(--lift)]">
        {picked ? <img key={picked} src={src(picked)} alt={alt} width={w} height={h} className="h-auto w-full motion-safe:animate-[appear_.35s_ease-out]" /> : (
          <>
            <img src={src('daylight')} alt={alt} width={w} height={h} className="h-auto w-full dark:hidden" />
            <img src={src('midnight')} alt={alt} width={w} height={h} className="hidden h-auto w-full dark:block" />
          </>
        )}
      </div>
      <div role="radiogroup" aria-label="Theme" className="mt-4 flex flex-wrap justify-center gap-1.5">
        {LOOKS.map(({ id, title, colors: [page, panel, accent] }) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={picked === id}
            onPointerEnter={() => { new Image().src = src(id); }}
            onClick={() => pick(id)}
            className={`inline-flex h-8 items-center gap-2 rounded-full border ps-1.5 pe-3 text-[0.82rem] font-medium transition-colors ${picked === id ? 'border-ink bg-wash-strong' : 'border-line text-ink-2 hover:bg-wash hover:text-ink'}`}
          >
            <span aria-hidden="true" className="size-5 rounded-full border border-line-strong" style={{ background: `linear-gradient(135deg, ${page} 0 34%, ${panel} 34% 52%, ${accent} 52%)` }} />
            {title}
          </button>
        ))}
      </div>
    </div>
  );
}
