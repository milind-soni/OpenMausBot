import { useLayoutEffect, useRef, type ReactNode } from "react";

import { captionChrome, useDesktopCapabilities, windowFramed } from "../DesktopCapabilities";

/** The width of the Windows caption buttons, drawn over the window's top right corner when it has no frame of its own. */
const CAPTION_BUTTONS = 140;
const LEAST_SIDE = 40;

/** Both sides are as wide as the wider one, so the middle stays centred and is the first to give way. */
function useEvenSides(captions: boolean) {
  const header = useRef<HTMLElement>(null), start = useRef<HTMLDivElement>(null), end = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = header.current, sides = [start.current, end.current];
    if (!box) return;
    const measure = () => {
      const corner = window.innerWidth - CAPTION_BUTTONS, { right } = box.getBoundingClientRect();
      const clear = captions ? Math.max(0, right - Number.parseFloat(getComputedStyle(box).paddingRight || "0") - corner) : 0;
      const [first = 0, last = 0] = sides.map((side) => side?.offsetWidth ?? 0);
      box.style.setProperty("--header-clear", `${clear}px`);
      box.style.setProperty("--header-side", `${Math.ceil(Math.max(LEAST_SIDE, first, last + clear))}px`);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    for (const part of [box, ...sides]) if (part) observer.observe(part);
    return () => observer.disconnect();
  }, [captions]);
  return { header, start, end };
}

/** The top of every screen of a team: who or what it is in the middle, at most one control at the end. On a phone the
 * start is the way back to the list, which the app draws. */
export function TeamHeader({ children, start, end }: { children?: ReactNode; start?: ReactNode; end?: ReactNode }) {
  const { capabilities } = useDesktopCapabilities();
  const { dragProps, noDragStyle, windowsCaption } = captionChrome(capabilities.windowChrome);
  const refs = useEvenSides(windowsCaption && !windowFramed(capabilities));
  return (
    <header ref={refs.header} {...dragProps} data-look="chat-header" data-team-header=""
      className="@container/header grid h-[60px] shrink-0 touch:max-md:h-16 grid-cols-[minmax(var(--header-side,2.5rem),1fr)_minmax(0,auto)_minmax(var(--header-side,2.5rem),1fr)] max-md:grid-cols-[minmax(2.5rem,1fr)_minmax(0,auto)_minmax(var(--header-side,2.5rem),1fr)] items-center gap-3 px-4 max-md:px-3">
      <div className="flex justify-start"><div ref={refs.start} className="pointer-events-auto flex shrink-0 items-center gap-2" style={noDragStyle}>{start}</div></div>
      <div className="flex min-w-0 justify-center">{children && <div className="pointer-events-auto flex min-w-0 max-w-[360px]" style={noDragStyle}>{children}</div>}</div>
      <div className="flex justify-end pe-(--header-clear)"><div ref={refs.end} className="pointer-events-auto flex shrink-0 items-center gap-2" style={noDragStyle}>{end}</div></div>
    </header>
  );
}
