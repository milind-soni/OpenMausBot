'use client';

import { EyeOff, Eye, FolderOpen, type LucideIcon, Send, Users } from 'lucide-react';
import { useState } from 'react';
import { Face, type FaceName } from '../face';
import { Pick } from './pick';

type Person = 'you' | 'teammate' | 'admin';
const PEOPLE: [Person, string][] = [['you', 'You'], ['teammate', 'Priya, a teammate'], ['admin', 'An admin']];

const THINGS: { icon?: LucideIcon; bot?: FaceName; what: string; sees: Person[] }[] = [
  { bot: 'scout', what: 'Your own conversation with Scout', sees: ['you'] },
  { bot: 'scout', what: 'What Scout remembers about you', sees: ['you'] },
  { icon: Send, what: 'What you write to Leo', sees: ['you'] },
  { bot: 'fern', what: 'Fern, a bot you haven’t shared', sees: ['you', 'admin'] },
  { bot: 'scout', what: 'Scout’s shared chat', sees: ['you', 'teammate', 'admin'] },
  { icon: Users, what: 'Everyone, the team’s group chat', sees: ['you', 'teammate', 'admin'] },
  { icon: FolderOpen, what: 'Team files', sees: ['you', 'teammate', 'admin'] },
];

const LINE: Record<Person, string> = {
  you: 'You see everything you started and everything that’s shared with you.',
  teammate: 'The first four don’t show up for Priya at all, not even in search.',
  admin: 'An admin sees what your own conversations cost, never what they say.',
};

/** Pick a person and see which of your things they can open. */
export function WhoSeesDemo() {
  const [person, setPerson] = useState<Person>('you');
  return (
    <div className="shot-stage not-prose my-7" role="group" aria-label="Demo: what each person on a team can open">
      <div className="w-full max-w-[33rem] rounded-[18px] border border-line bg-page p-4 text-[0.92rem] shadow-lift sm:p-5">
        <Pick label="Who is looking" options={PEOPLE} value={person} onPick={setPerson} />
        <ul className="mt-3">
          {THINGS.map(({ icon: Icon, bot, what, sees }) => {
            const can = sees.includes(person);
            return (
              <li key={what} className="flex min-h-10.5 items-center gap-3 border-t border-line py-2 first:border-0">
                <span aria-hidden="true" className={`grid size-5.5 shrink-0 place-items-center transition-[color,filter,opacity] ${can ? 'text-ink-2' : 'text-ink-3 opacity-60 grayscale'}`}>{bot ? <Face name={bot} size={22} /> : Icon ? <Icon className="size-4" /> : null}</span>
                <span className={`flex-1 transition-colors ${can ? '' : 'text-ink-3'}`}>{what}</span>
                <span className={`inline-flex shrink-0 items-center gap-1.5 text-[0.82rem] font-medium transition-colors ${can ? 'text-green' : 'text-ink-3'}`}>
                  {can ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />} {can ? 'Can open' : 'Hidden'}
                </span>
              </li>
            );
          })}
        </ul>
        <p aria-live="polite" className="mt-3 rounded-[12px] bg-ground px-3.5 py-2.5 text-[0.86rem] text-ink-2">{LINE[person]}</p>
      </div>
    </div>
  );
}
