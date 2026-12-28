'use client';

import { Check, Hand } from 'lucide-react';
import { useState } from 'react';
import { Face, hue, hueOf } from '../face';
import { Pick } from './pick';

const JOBS = [
  { what: 'Read BookingForm.tsx', asks: () => false },
  { what: 'Change one line in it', asks: (ask: boolean) => ask },
  { what: 'Run the tests', asks: (ask: boolean) => ask },
  { what: 'Push the fix to GitHub', asks: (ask: boolean) => ask },
  { what: 'Email Tom that it’s fixed', asks: (ask: boolean, sends: boolean) => ask || sends },
];

/** Pick an access level and see which steps of one job wait for you. */
export function AccessDemo() {
  const [ask, setAsk] = useState(false);
  const [sends, setSends] = useState(false);
  const waiting = JOBS.filter((job) => job.asks(ask, sends)).length;
  return (
    <div style={hue(hueOf('dev'))} className="shot-stage hued not-prose my-7" role="group" aria-label="Demo: what each access level asks about">
      <div className="w-full max-w-[31rem] rounded-[18px] border border-line bg-page p-4 text-[0.92rem] shadow-lift sm:p-5">
        <Pick label="Access" options={[['full', 'Full access'], ['ask', 'Ask for approval']]} value={ask ? 'ask' : 'full'} onPick={(level) => setAsk(level === 'ask')} />
        <p className="mt-4 flex items-center gap-2 text-[0.86rem] text-ink-2"><Face name="dev" size={22} /> You ask Dev: “Fix the booking form, then tell Tom.”</p>
        <ul className="mt-1.5">
          {JOBS.map((job) => {
            const asks = job.asks(ask, sends);
            return (
              <li key={job.what} className="flex min-h-10 items-center gap-3 border-t border-line py-2 first:border-0">
                <span className="flex-1">{job.what}</span>
                <span className={`inline-flex items-center gap-1.5 text-[0.82rem] font-medium transition-colors ${asks ? 'text-amber' : 'text-green'}`}>
                  {asks ? <Hand className="size-3.5" /> : <Check className="size-3.5" />} {asks ? 'Asks you' : 'Goes ahead'}
                </span>
              </li>
            );
          })}
        </ul>
        <label className={`mt-2 flex items-center gap-3 border-t border-line pt-3.5 text-[0.88rem] ${ask ? 'text-ink-3' : ''}`}>
          <span className="flex-1">Sending on your behalf: ask every time</span>
          <input type="checkbox" role="switch" checked={ask || sends} disabled={ask} onChange={(event) => setSends(event.target.checked)} className="peer sr-only" />
          <span aria-hidden="true" className="relative h-5.5 w-9.5 rounded-full bg-line-strong transition-colors after:absolute after:start-0.5 after:top-0.5 after:size-4.5 after:rounded-full after:bg-white after:shadow after:transition-transform peer-checked:bg-green peer-checked:after:translate-x-4 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-blue" />
        </label>
        <p aria-live="polite" className="mt-3.5 rounded-[12px] bg-ground px-3.5 py-2.5 text-[0.86rem] text-ink-2">
          {waiting === 0 ? 'Dev finishes on its own and tells you when it’s done.' : waiting === 1 ? 'Dev does the work, then waits for you before it sends the email.' : `Dev stops ${waiting} times for your OK.`}
        </p>
      </div>
    </div>
  );
}
