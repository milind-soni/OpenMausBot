'use client';

import { Check, Clock, LoaderCircle, Pause } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Face, type FaceName, hue, hueOf } from '../face';

const JOBS: { face: FaceName; what: string; busy: string; done: string }[] = [
  { face: 'inbox', what: 'Morning brief', busy: 'Due at 8:00', done: 'Sent at 8:00' },
  { face: 'scout', what: 'Glaze price watch', busy: 'Checking', done: 'No change' },
  { face: 'nib', what: 'Newsletter draft', busy: 'Writing', done: 'Ready to read' },
];

function Laptop({ closed }: { closed: boolean }) {
  return (
    <svg viewBox="0 0 132 84" className="h-24 w-auto" aria-hidden="true">
      <g className="origin-[66px_70px] transition-transform duration-500 ease-in-out" style={{ transform: closed ? 'scaleY(0.06)' : 'none' }}>
        <rect x="21" y="7" width="90" height="63" rx="6" className={`stroke-ink-3 transition-[fill] duration-300 ${closed ? 'fill-ink-3' : 'fill-card'}`} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        <g className={`transition-opacity ${closed ? 'opacity-0 duration-200' : 'opacity-100 duration-500'}`}>
          <rect x="27" y="13" width="22" height="51" rx="3" className="fill-wash-strong" />
          {JOBS.map(({ face }, index) => <image key={face} href={`/screenshots/site/faces/${hueOf(face)}-s.webp`} x="32" y={15 + index * 13} width="13" height="13" />)}
          <rect x="80" y="18" width="24" height="7" rx="3.5" fill="var(--hue-blue)" opacity="0.35" />
          <rect x="55" y="31" width="36" height="7" rx="3.5" className="fill-wash-strong" /><rect x="55" y="42" width="28" height="7" rx="3.5" className="fill-wash-strong" />
        </g>
      </g>
      <path d="M8 70h116l-5 7.2a4 4 0 0 1-3.3 1.8H16.3a4 4 0 0 1-3.3-1.8z" className="fill-ink-3" />
    </svg>
  );
}

function Server({ sent }: { sent: boolean }) {
  return (
    <svg viewBox="0 0 172 84" className="h-24 w-auto" aria-hidden="true">
      <path d="M38 74a24 24 0 0 1-3.6-47.7A31 31 0 0 1 93 21.5 26.5 26.5 0 0 1 97 74z" className="fill-card stroke-ink-3" strokeWidth="1.5" />
      <rect x="42" y="40" width="46" height="10" rx="3" className="fill-wash-strong" /><rect x="42" y="54" width="46" height="10" rx="3" className="fill-wash-strong" />
      <circle cx="49" cy="45" r="2.2" className="fill-green motion-safe:animate-pulse" /><circle cx="49" cy="59" r="2.2" className="fill-green motion-safe:animate-pulse" />
      <rect x="130" y="13" width="34" height="63" rx="6.5" className="fill-card stroke-ink-3" strokeWidth="1.5" />
      <g className={`transition-[opacity,transform] duration-500 ${sent ? 'opacity-100' : 'translate-y-1 opacity-0'}`}>
        <rect x="134" y="25" width="26" height="15" rx="3.5" fill="var(--hue-blue)" opacity="0.2" /><image href="/screenshots/site/faces/blue-s.webp" x="135" y="27.5" width="10" height="10" />
        <rect x="146.5" y="29" width="11" height="2.6" rx="1.3" className="fill-ink-2" /><rect x="146.5" y="33.5" width="8" height="2.6" rx="1.3" className="fill-ink-3" />
      </g>
      <path d="M121 44h5" className={`stroke-ink-3 transition-opacity duration-500 ${sent ? 'opacity-100' : 'opacity-30'}`} strokeWidth="1.5" strokeDasharray="2 2" />
    </svg>
  );
}

function Home({ drawing, title, waits, done }: { drawing: ReactNode; title: string; waits: boolean; done: number }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col rounded-[18px] border border-line bg-page p-4 sm:p-5">
      <div className="flex h-28 items-end justify-center pb-3">{drawing}</div>
      <div className="text-center text-[0.92rem] font-semibold">{title}</div>
      <ul className="mt-3">
        {JOBS.map((job, index) => (
          <li key={job.what} className={`flex min-h-11 items-center gap-2.5 border-t border-line text-[0.86rem] transition-opacity duration-500 ${waits ? 'opacity-55' : ''}`}>
            <Face name={job.face} size={22} className={waits ? 'grayscale' : ''} />
            <span className="min-w-0 flex-1 truncate">{job.what}</span>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.8rem] text-ink-2">
              {waits ? <><Pause className="size-3.5" /> Waits</> : index < done ? <><Check className="size-3.5 text-green" /> {job.done}</> : <>{index ? <LoaderCircle className="size-3.5 animate-spin" /> : <Clock className="size-3.5" />} {job.busy}</>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Close the laptop: the bots on it wait, the ones in the Cloud go on. */
export function CloudDemo() {
  const [closed, setClosed] = useState(false);
  const [done, setDone] = useState(0);
  useEffect(() => {
    if (!closed) return;
    const timers = JOBS.map((_, index) => setTimeout(() => setDone(index + 1), 900 + index * 900));
    return () => { timers.forEach(clearTimeout); setDone(0); };
  }, [closed]);
  return (
    <div style={hue(null)} className="shot-stage hued not-prose my-7 flex-col! gap-4" role="group" aria-label="Demo: what keeps running when the laptop is closed">
      <div className="flex w-full flex-col gap-3 sm:flex-row">
        <Home drawing={<Laptop closed={closed} />} title="On this computer" waits={closed} done={0} />
        <Home drawing={<Server sent={done > 0} />} title="On MausBot Cloud" waits={false} done={done} />
      </div>
      <div className="flex w-full flex-col items-center gap-2.5 text-center">
        <button type="button" aria-pressed={closed} onClick={() => setClosed(!closed)} className="h-9.5 rounded-full bg-ink px-5 text-[0.88rem] font-medium text-page transition-opacity hover:opacity-85">{closed ? 'Open the laptop' : 'Close the laptop'}</button>
        <p aria-live="polite" className="text-[0.88rem] text-ink-2">{closed ? 'Your bots there wait until you open it. In the Cloud, work goes on and your phone tells you.' : 'While it’s open, both work the same.'}</p>
      </div>
    </div>
  );
}
