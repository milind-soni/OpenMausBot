'use client';

import { useState } from 'react';
import { type Hue, hue, Maus } from '../face';

const COLOURS: [Hue, string][] = [['coral', 'Coral'], ['red', 'Red'], ['orange', 'Orange'], ['yellow', 'Yellow'], ['green', 'Green'], ['teal', 'Teal'], ['cyan', 'Cyan'], ['blue', 'Blue'], ['purple', 'Purple'], ['pink', 'Pink']];

/** Pick a bot's colour and see its picture and your messages to it change. */
export function ColourDemo() {
  const [picked, pick] = useState<Hue>('coral');
  return (
    <div style={hue(picked)} className="shot-stage hued not-prose my-7 flex-col! items-center gap-6" role="group" aria-label="Demo: a bot’s colour">
      <div className="flex w-full max-w-[25rem] flex-col items-center rounded-[20px] bg-page p-5 pt-6 shadow-lift">
        <Maus key={picked} colour={picked} size={92} className="motion-safe:animate-[appear_.25s_ease-out]" />
        <div className="mt-2.5 text-[1.02rem] font-semibold">Nib</div>
        <div className="text-[0.84rem] text-ink-3">Writer and editor</div>
        <div className="mt-5 flex w-full flex-col gap-2 text-[0.9rem]">
          <div className="max-w-[82%] self-end rounded-[16px] bg-tint-strong px-3.5 py-2">Turn my notes into a short announcement.</div>
          <div className="max-w-[82%] self-start rounded-[16px] bg-ground px-3.5 py-2">Here it is. Vera checked every date.</div>
        </div>
      </div>
      <div role="radiogroup" aria-label="Color" className="flex flex-wrap justify-center gap-2.5">
        {COLOURS.map(([colour, name]) => (
          <button
            key={colour}
            type="button"
            role="radio"
            aria-checked={picked === colour}
            aria-label={name}
            title={name}
            onClick={() => pick(colour)}
            style={{ background: `var(--hue-${colour})` }}
            className={`size-7 rounded-full transition-[scale,box-shadow] hover:scale-110 ${picked === colour ? 'shadow-[0_0_0_2.5px_var(--page),0_0_0_4.5px_var(--ink)]' : ''}`}
          />
        ))}
      </div>
    </div>
  );
}
