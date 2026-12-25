import type { ReactNode } from "react";

import { useCaptionChrome } from "../DesktopCapabilities";

/** The top of every screen of a team: who or what it is in the middle, at most one control at the end. On a phone the
 * start is the way back to the list, which the app draws. */
export function TeamHeader({ children, start, end }: { children?: ReactNode; start?: ReactNode; end?: ReactNode }) {
  const { dragProps, noDragStyle } = useCaptionChrome();
  return (
    <header {...dragProps} data-look="chat-header" data-team-header=""
      className="grid h-[60px] shrink-0 grid-cols-[minmax(2.5rem,1fr)_minmax(0,auto)_minmax(2.5rem,1fr)] items-center gap-3 px-4 max-md:px-3">
      <div className="flex min-w-0 justify-start">{start && <span className="flex min-w-0" style={noDragStyle}>{start}</span>}</div>
      <div className="flex min-w-0 justify-center">{children && <span className="flex min-w-0" style={noDragStyle}>{children}</span>}</div>
      <div className="flex min-w-0 justify-end">{end && <span className="flex min-w-0 shrink-0 items-center gap-2" style={noDragStyle}>{end}</span>}</div>
    </header>
  );
}
