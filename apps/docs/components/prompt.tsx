'use client';

import { Check, Copy } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { Face, type FaceName, hue, hueOf } from './face';
import { useCopy } from './use-copy';

/** A message to paste into the app, in its bot's colour, as your side of a chat is there. `to` names who it is for; `face` shows that bot. */
export function Prompt({ to, face, children }: { to?: string; face?: FaceName; children: ReactNode }) {
  const words = useRef<HTMLDivElement>(null);
  const [copied, copy] = useCopy(() => words.current?.innerText.trim() ?? '');
  return (
    <div data-prompt="" style={face ? hue(hueOf(face)) : undefined} className="hued not-prose my-5 rounded-[20px] bg-tint">
      <div data-prompt-head="" className="flex items-center gap-1.5 ps-3.5 pe-2 pt-2.5 text-[0.84rem] font-medium text-hue-text">
        {face ? <Face name={face} size={24} /> : null}
        <span data-prompt-to="">{to ? `Say this to ${to}` : 'Try saying'}</span>
        <button type="button" onClick={copy} className="ms-auto inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[0.8rem] transition-colors hover:bg-tint-strong [&_svg]:size-3.5">
          {copied ? <Check /> : <Copy />} <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <div ref={words} className="px-4 pt-1 pb-3.5 text-[0.97rem] leading-[1.6] text-ink [&_p]:m-0 [&_p+p]:mt-2.5 [&_ul]:mt-1.5 [&_ul]:list-disc [&_ul]:ps-5 [&_ol]:mt-1.5 [&_ol]:list-decimal [&_ol]:ps-5">
        {children}
      </div>
    </div>
  );
}

/** Several short messages, one to a row. */
export function Prompts({ children }: { children: ReactNode }) {
  return <div className="prompts not-prose">{children}</div>;
}
