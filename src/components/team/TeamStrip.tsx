import type { ReactNode } from "react";

const LINE = "[&>[role=status]]:min-h-9 [&>[role=status]]:flex-nowrap [&>[role=status]>span]:min-w-0 [&>[role=status]>span]:truncate [&>[role=status]]:border-0 [&>[role=status]]:px-4 [&>[role=status]]:py-2 [&>[role=status]]:text-[14px] [&>[role=status]]:leading-5 [&_button]:text-ink";
const ONLY_THE_FIRST = "[&>[role=status]~[role=status]]:hidden";

/** The line across the top of a team's screens: the first of `children` that has something to say, and never two. */
export function TeamStrip({ children }: { children: ReactNode }) {
  return <div data-team-strip="" className={`contents ${LINE} ${ONLY_THE_FIRST}`}>{children}</div>;
}
