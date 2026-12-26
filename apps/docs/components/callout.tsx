import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { type Hue, hue } from './face';

const KINDS: Record<'info' | 'warn' | 'error', { icon: typeof Info; colour: Hue }> = {
  info: { icon: Info, colour: 'blue' },
  warn: { icon: TriangleAlert, colour: 'yellow' },
  error: { icon: CircleAlert, colour: 'red' },
};

/** A note the reader must not miss. At most one or two on a page. */
export function Callout({ type = 'info', title, children }: { type?: keyof typeof KINDS; title?: ReactNode; children?: ReactNode }) {
  const { icon: Icon, colour } = KINDS[type];
  return (
    <aside style={hue(colour)} className="hued my-5 flex gap-3 rounded-[16px] bg-tint px-4 py-3.5 text-[0.92rem] leading-[1.6]">
      <Icon aria-hidden="true" className="mt-[0.28em] size-4 shrink-0 text-hue-text" />
      <div className="min-w-0 [&_p]:my-0 [&_p+p]:mt-2">
        {title ? <p className="font-semibold text-ink">{title}</p> : null}
        {children}
      </div>
    </aside>
  );
}
