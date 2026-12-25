import Link from 'fumadocs-core/link';
import type { ReactNode } from 'react';
import { Flock } from './flock';

const PILL = 'inline-flex h-11 items-center rounded-full px-5.5 text-[0.95rem] font-medium';

export function Hero() {
  return (
    <div className="not-prose pt-3 text-center sm:pt-8">
      <Flock />
      <h1 className="mx-auto mt-8 max-w-[44rem] text-[2.45rem] leading-[1.08] font-semibold tracking-[-0.034em] text-balance sm:text-[3.3rem]">A team of AI agents you talk to like people</h1>
      <p className="mx-auto mt-4 max-w-[42rem] text-[1.15rem] leading-[1.5] text-balance text-ink-2">Ask for something in a chat. Watch it get done. Step in whenever you like.</p>
      <div className="mt-7 flex flex-wrap justify-center gap-2.5">
        <Link href="/docs/getting-started/installation" className={`${PILL} bg-ink text-page transition-opacity hover:opacity-85`}>Get started</Link>
        <Link href="/docs/examples" className={`${PILL} bg-wash-strong transition-colors hover:bg-line-strong`}>See examples</Link>
      </div>
    </div>
  );
}

/** A list of lists, laid out as columns: the home page's index. */
export function Links({ children }: { children: ReactNode }) {
  return <div className="links-index not-prose my-6">{children}</div>;
}
