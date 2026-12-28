import type { ReactNode } from 'react';

/** One quiet word about where something works: "Early", "Mac", "Pro plan". */
export function Tag({ children }: { children: ReactNode }) {
  return <span className="ms-1.5 inline-flex h-[1.5em] items-center rounded-full bg-tint-strong px-[0.7em] align-middle text-[0.74rem] leading-none font-medium text-hue-text">{children}</span>;
}
