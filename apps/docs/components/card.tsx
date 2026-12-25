import Link from 'fumadocs-core/link';
import { ArrowUpRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Face, type FaceName, type Hue, hue, hueOf, Maus } from './face';

export function Cards({ children, columns = 2 }: { children: ReactNode; columns?: 2 | 3 }) {
  return <div className={`not-prose my-6 grid grid-cols-1 gap-3 sm:grid-cols-2 ${columns === 3 ? 'lg:grid-cols-3' : ''}`}>{children}</div>;
}

/** A card wears the colour of its bot, or of `colour`; without either, its page's. `and` is a second bot on the same job. */
export function Card({ title, description, href, face, and, colour, icon, step, children }: { title: ReactNode; description?: ReactNode; href?: string; face?: FaceName; and?: FaceName; colour?: Hue; icon?: ReactNode; step?: number; children?: ReactNode }) {
  const outside = href?.startsWith('http');
  const own = face ? hueOf(face) : colour;
  const inside = (
    <>
      {face ? <span className="mb-3 -ms-1 flex"><Face name={face} size={46} />{and ? <Face name={and} size={46} className="-ms-2" /> : null}</span> : colour && !step ? <Maus colour={colour} size={46} className="mb-3 -ms-1" /> : null}
      {step ? <span className="mb-3.5 grid size-8 place-items-center rounded-full bg-tint-strong text-[0.92rem] font-semibold text-hue-text">{step}</span> : null}
      {icon ? <span className="mb-3 block text-hue-text [&_svg]:size-5">{icon}</span> : null}
      <span className="flex items-center gap-1 text-[1rem] leading-snug font-semibold tracking-[-0.008em] text-ink">
        {title}
        {outside ? <ArrowUpRight className="size-3.5 text-ink-3" /> : null}
      </span>
      {description ? <span className="mt-1 block text-[0.9rem] leading-[1.5] text-ink-2">{description}</span> : null}
      {children ? <span className="mt-1 block text-[0.9rem] leading-[1.5] text-ink-2 [&_p]:m-0">{children}</span> : null}
    </>
  );
  const box = 'hued block rounded-[20px] p-5 transition-[background-color,filter] duration-150 [background:var(--ground-fill,var(--tint))]';
  const style = own === undefined ? undefined : hue(own);
  return href ? <Link href={href} data-card="" style={style} className={`${box} hover:[background:var(--ground-fill,var(--tint-strong))] hover:saturate-150`}>{inside}</Link> : <div style={style} className={box}>{inside}</div>;
}
