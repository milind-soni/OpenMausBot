'use client';

import type { ReactNode } from 'react';
import { useState } from 'react';
import { hue, hueOf } from '../face';
import { Prompt } from '../prompt';
import { Pick } from './pick';

type Place = 'here' | 'browser' | 'private' | 'cloud';

const PLACES: Record<Place, { name: string; line: string; try: string; hand: [number, number] }> = {
  here: { name: 'This computer', line: 'The bot uses your own apps, files and sign-ins, mostly behind your windows. It can borrow your mouse for a moment.', try: 'Open the workshop budget in Excel and chart last month.', hand: [262, 146] },
  browser: { name: 'Browser', line: 'The bot gets a browser of its own. It is signed in nowhere until you sign in there.', try: 'Find the Old Mill’s opening hours and send me the link.', hand: [252, 150] },
  private: { name: 'Private desktop', line: 'A second desktop inside your computer. The bot sees only the folders you share with it.', try: 'Install a photo tool and shrink every picture in the shared folder.', hand: [262, 142] },
  cloud: { name: 'Cloud desktop', line: 'A desktop on the internet. Your computer and its screen stay yours.', try: 'Fill in the craft fair’s sign-up form and stop before you submit it.', hand: [506, 128] },
};
const NAMES = Object.entries(PLACES).map(([id, { name }]) => [id as Place, name] as const);

const soft = 'fill-wash-strong';
const Bars = ({ x, y, rows }: { x: number; y: number; rows: number[] }) => <>{rows.map((width, index) => <rect key={index} x={x} y={y + index * 10} width={width} height={4.5} rx={2.25} className={soft} />)}</>;
const Dots = ({ x, y }: { x: number; y: number }) => <>{[0, 6, 12].map((step) => <circle key={step} cx={x + step} cy={y} r={1.8} className="fill-line-strong" />)}</>;
const window = 'fill-page stroke-line-strong';

function Layer({ on, children }: { on: boolean; children: ReactNode }) {
  return <g className={`transition-[opacity,transform] duration-300 ${on ? 'opacity-100' : 'pointer-events-none translate-y-1 opacity-0'}`}>{children}</g>;
}

function Desk({ place }: { place: Place }) {
  const [x, y] = PLACES[place].hand;
  return (
    <svg viewBox="0 0 620 228" className="h-auto w-full" aria-hidden="true">
      <g className="transition-transform duration-700 ease-[cubic-bezier(.3,.8,.2,1)]" style={{ transform: `translateX(${place === 'cloud' ? 10 : 125}px)` }}>
        {/* Your computer, and the window you are working in */}
        <rect x="26" y="14" width="318" height="192" rx="11" className="fill-card stroke-ink-3" strokeWidth="1.5" />
        <path d="M8 206h354l-9 11a7 7 0 0 1-5.4 2.5H22.4a7 7 0 0 1-5.4-2.5z" className="fill-ink-3" />
        <Layer on={place === 'here'}>
          <rect x="150" y="62" width="172" height="118" rx="7" className={window} />
          <Dots x={160} y={72} />
          <rect x="162" y="86" width="148" height="82" rx="3" className="fill-ground" />
          {[22, 38, 30, 52].map((height, index) => <rect key={height} x={180 + index * 30} y={158 - height} width="17" height={height} rx="2" fill="var(--hue)" opacity={0.35 + index * 0.15} />)}
        </Layer>
        <rect x="44" y="32" width="124" height="138" rx="7" className={window} />
        <Dots x={54} y={42} />
        <rect x="54" y="56" width="58" height="7" rx="3.5" className="fill-ink-3" opacity="0.5" />
        <Bars x={54} y={72} rows={[98, 90, 102, 70, 0, 94, 82]} />
        <text x="54" y="160" className="fill-ink-3" fontSize="9.5">You</text>

        <Layer on={place === 'browser'}>
          <rect x="150" y="50" width="180" height="134" rx="7" className={window} />
          <Dots x={160} y={61} />
          <rect x="184" y="55.5" width="134" height="11" rx="5.5" className={soft} />
          <path d="M150 72h180" className="stroke-line" />
          <rect x="162" y="82" width="70" height="8" rx="4" className="fill-ink-3" opacity="0.5" />
          <Bars x={162} y={98} rows={[150, 138, 146]} />
          <rect x="162" y="134" width="106" height="17" rx="8.5" className="fill-ground stroke-line-strong" /><rect x="274" y="134" width="40" height="17" rx="8.5" fill="var(--hue)" opacity="0.85" />
          <Bars x={162} y={162} rows={[120]} />
        </Layer>
        <Layer on={place === 'private'}>
          <rect x="150" y="50" width="180" height="134" rx="7" className={window} />
          <Dots x={160} y={60} />
          <rect x="158" y="70" width="164" height="106" rx="4" fill="var(--hue)" opacity="0.16" />
          <rect x="170" y="82" width="82" height="58" rx="4" className={window} /><Bars x={178} y={92} rows={[62, 50, 58, 34]} />
          <rect x="224" y="96" width="82" height="56" rx="4" className={window} /><Bars x={232} y={106} rows={[60, 44, 52]} />
          <rect x="204" y="159" width="72" height="11" rx="5.5" className="fill-page" opacity="0.9" />
          {[0, 1, 2, 3].map((index) => <rect key={index} x={212 + index * 15} y="161.5" width="6" height="6" rx="1.5" className="fill-ink-3" opacity="0.6" />)}
        </Layer>
        <Layer on={place === 'cloud'}>
          <path d="M344 128h32" className="stroke-ink-3" strokeWidth="1.5" strokeDasharray="3 4" />
          <path d="M422 196a45 45 0 0 1-6-89.6A60 60 0 0 1 530 88a54 54 0 0 1 10 108z" className="fill-card stroke-ink-3" strokeWidth="1.5" />
          <rect x="420" y="96" width="124" height="80" rx="6" className={window} />
          <rect x="426" y="102" width="112" height="68" rx="3" fill="var(--hue)" opacity="0.16" />
          <rect x="436" y="110" width="66" height="44" rx="3.5" className={window} /><Bars x={443} y={118} rows={[50, 38, 46]} />
          <rect x="458" y="160" width="48" height="6" rx="3" className="fill-page" />
        </Layer>

        {/* Scout, wherever it is working */}
        <g className="transition-transform duration-700 ease-[cubic-bezier(.3,.8,.2,1)]" style={{ transform: `translate(${x}px, ${y}px)` }}>
          <g className="motion-safe:animate-[nudge_3.6s_ease-in-out_infinite]">
            <image href="/screenshots/site/faces/purple-s.webp" x="-5" y="-4" width="40" height="40" />
            <rect x="25" y="30" width="38" height="16" rx="8" fill="var(--hue)" /><text x="44" y="41.3" textAnchor="middle" fill="#fff" fontSize="9.5" fontWeight="600">Scout</text>
          </g>
        </g>
      </g>
    </svg>
  );
}

/** Pick where a bot works and see whose screen it uses. */
export function WhereDemo() {
  const [place, setPlace] = useState<Place>('here');
  return (
    <div style={hue(hueOf('scout'))} className="shot-stage hued not-prose my-7 flex-col! items-center gap-5" role="group" aria-label="Demo: the places a bot can work">
      <Pick label="Where Scout works" options={NAMES} value={place} onPick={setPlace} />
      <div className="w-full max-w-[37rem]"><Desk place={place} /></div>
      <div className="w-full max-w-[33rem]" aria-live="polite">
        <p className="mx-auto min-h-[3.1em] max-w-[29rem] text-center text-[0.92rem] text-balance text-ink-2">{PLACES[place].line}</p>
        <div className="-mb-5"><Prompt key={place} to="Scout" face="scout">{PLACES[place].try}</Prompt></div>
      </div>
    </div>
  );
}
