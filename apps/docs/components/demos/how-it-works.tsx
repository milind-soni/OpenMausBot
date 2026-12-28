'use client';

import Link from 'fumadocs-core/link';
import { createContext, type ReactNode, useContext, useState } from 'react';
import shots from '@/content/shots.json';
import { type Hue, hue } from '../face';

const picture = shots.window;
type Place = keyof typeof picture.marks;
const PLACES = Object.keys(picture.marks) as Place[];
const spot = (place: Place) => { const [left, top, width, height] = picture.marks[place]; return { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }; };
/** Beside its place, never on it: small buttons must stay readable. */
const NUMBER: Record<Place, string> = {
  bots: '-end-2.5 top-1/2',
  chat: '-end-2.5 top-1/3',
  ai: '-start-5 top-1/2 -translate-y-1/2 sm:-start-7',
  computer: 'start-1/2 -bottom-5 -translate-x-1/2 sm:-bottom-7',
  apps: 'start-1/2 -top-4 -translate-x-1/2 sm:-top-5',
  automations: 'start-1/2 -top-4 -translate-x-1/2 sm:-top-5',
  approvals: 'start-1/2 -bottom-5 -translate-x-1/2 sm:-bottom-7',
};
const HUES: Record<Place, Hue> = { bots: 'blue', chat: 'orange', ai: 'pink', computer: 'purple', apps: 'teal', automations: 'yellow', approvals: 'green' };
const Picked = createContext<{ at?: Place; pick: (place?: Place) => void }>({ pick: () => {} });

/** The app's window with its parts numbered. Point at a word to see where it is, or at a number to read what it is. */
export function HowItWorks({ children }: { children: ReactNode }) {
  const [at, pick] = useState<Place>();
  return (
    <Picked value={{ at, pick }}>
      <div className="not-prose my-7" onPointerLeave={() => pick(undefined)}>
        <div className="relative">
          <div className="relative overflow-hidden rounded-[12px] shadow-[0_0_0_1px_var(--line),var(--lift)]">
            <img src="/screenshots/site/window-light.webp" alt="The MausBot window: bots in the sidebar, and a chat with Scout" width={picture.w} height={picture.h} className="h-auto w-full dark:hidden" />
            <img src="/screenshots/site/window-dark.webp" alt="The MausBot window: bots in the sidebar, and a chat with Scout" width={picture.w} height={picture.h} className="hidden h-auto w-full dark:block" />
            <span
              aria-hidden="true"
              style={{ ...spot(at ?? 'chat'), ...hue(HUES[at ?? 'chat']) }}
              className={`absolute rounded-[10px] shadow-[0_0_0_3px_var(--hue),0_0_0_200vmax_rgb(0_0_0/0.3)] transition-[left,top,width,height,opacity,box-shadow] duration-300 ease-out dark:shadow-[0_0_0_3px_var(--hue),0_0_0_200vmax_rgb(0_0_0/0.55)] ${at ? 'opacity-100' : 'opacity-0'}`}
            />
          </div>
          {PLACES.map((place, index) => (
            <button key={place} type="button" aria-label={`Show ${index + 1} on the list`} onPointerEnter={() => pick(place)} onFocus={() => pick(place)} onClick={() => pick(place)} style={{ ...spot(place), ...hue(HUES[place]) }} className="absolute rounded-[10px] outline-none">
              <span className={`absolute grid size-5 place-items-center rounded-full bg-hue-text text-[0.68rem] font-semibold text-page shadow-[0_0_0_2px_var(--page),0_2px_6px_rgb(0_0_0/0.35)] transition-[scale] sm:size-6 sm:text-[0.75rem] ${NUMBER[place]} ${at === place ? 'scale-120' : ''}`}>{index + 1}</span>
            </button>
          ))}
        </div>
        <ol className="mt-4 grid gap-x-6 sm:grid-cols-2">{children}</ol>
      </div>
    </Picked>
  );
}

/** One word of the seven: what it is, and where it sits in the window. */
export function Word({ at: place, name, href, children }: { at: Place; name: string; href: string; children: ReactNode }) {
  const { at, pick } = useContext(Picked);
  return (
    <li onPointerEnter={() => pick(place)} style={hue(HUES[place])} className={`hued -mx-2.5 flex gap-3 rounded-[14px] px-2.5 py-2.5 transition-colors ${at === place ? 'bg-tint' : ''}`}>
      <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-tint-strong text-[0.78rem] font-semibold text-hue-text">{PLACES.indexOf(place) + 1}</span>
      <span className="text-[0.92rem] leading-[1.5] text-ink-2 [&_p]:inline">
        <Link href={href} onFocus={() => pick(place)} className="font-semibold text-ink underline-offset-4 hover:underline">{name}</Link>
        <span className="block">{children}</span>
      </span>
    </li>
  );
}
