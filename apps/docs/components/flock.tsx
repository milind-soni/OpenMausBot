'use client';

import { useEffect, useRef } from 'react';
import { type Hue, Maus } from './face';

/** MausBot in the middle, everyone else by size. `wide` ones need a screen wider than a phone's. */
const ROW: { colour: Hue | 'mausbot'; size: number; drop: number; wide?: boolean }[] = [
  { colour: 'red', size: 50, drop: 22, wide: true },
  { colour: 'orange', size: 58, drop: 16, wide: true },
  { colour: 'yellow', size: 66, drop: 10 },
  { colour: 'green', size: 76, drop: 5 },
  { colour: 'teal', size: 88, drop: 1 },
  { colour: 'mausbot', size: 118, drop: 0 },
  { colour: 'cyan', size: 88, drop: 1 },
  { colour: 'blue', size: 76, drop: 5 },
  { colour: 'purple', size: 66, drop: 10 },
  { colour: 'pink', size: 58, drop: 16, wide: true },
  { colour: 'coral', size: 50, drop: 22, wide: true },
];

/** A maus with a face that can move. The numbers are where the app's own drawing has it, in hundredths of its size. */
function Moving({ colour, size }: { colour: Hue; size: number }) {
  return (
    <>
      <img src={`/screenshots/site/faces/${colour}-bare.webp`} alt="" width={size} height={size} className="size-full" />
      <svg viewBox="0 0 100 100" className="absolute inset-0 size-full overflow-visible fill-[#0a0a0a]">
        <g data-look="" className="transition-transform duration-150 ease-out">
          <g className="origin-[36px_45px] group-hover:animate-[blink_.32s_ease-in-out]">
            <ellipse cx="28.6" cy="45.3" rx="2.95" ry="5.3" />
            <ellipse cx="44" cy="44.5" rx="2.95" ry="5.3" />
          </g>
          <path d="M31.2 54.9Q36 60.3 40.6 54.6" fill="none" stroke="#0a0a0a" strokeWidth="2.6" strokeLinecap="round" />
        </g>
      </svg>
    </>
  );
}

const within = (value: number) => Math.max(-1, Math.min(1, value));

/** The whole team in a row. Their eyes follow the reader's pointer, as they do in the app. */
export function Flock() {
  const row = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!window.matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) return;
    let frame = 0;
    const look = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        for (const maus of row.current?.children ?? []) {
          const box = maus.getBoundingClientRect();
          const x = within((event.clientX - box.x - box.width / 2) / 300), y = within((event.clientY - box.y - box.height / 2) / 240);
          (maus.firstElementChild as HTMLElement).style.transform = `perspective(420px) rotateY(${x * 13}deg) rotateX(${y * -11}deg)`;
          maus.querySelector('[data-look]')?.setAttribute('style', `transform: translate(${x * 5.2}px, ${y * 4.6}px)`);
        }
      });
    };
    window.addEventListener('pointermove', look, { passive: true });
    return () => { window.removeEventListener('pointermove', look); cancelAnimationFrame(frame); };
  }, []);

  return (
    <div ref={row} aria-hidden="true" className="flex items-center justify-center [--flock:1] max-sm:[--flock:.7]">
      {ROW.map(({ colour, size, drop, wide }) => (
        <span key={colour} style={{ width: `calc(${size}px * var(--flock))`, translate: `0 calc(${drop}px * var(--flock))` }} className={`group relative mx-[-0.7%] aspect-square shrink-0 ${wide ? 'max-sm:hidden' : ''}`}>
          <span className="block size-full transition-transform duration-150 ease-out">{colour === 'mausbot' ? <Maus colour={colour} size={size} style={{ width: '100%', height: '100%' }} /> : <Moving colour={colour} size={size} />}</span>
        </span>
      ))}
    </div>
  );
}
