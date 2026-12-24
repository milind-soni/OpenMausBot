import { scrollParent } from "./scroll-within";

/** Blank room a list needs under its content for `scrollTop` to stay where it is: what the view shows past the end. */
export function slackFor(scrollTop: number, clientHeight: number, contentHeight: number): number {
  return Math.max(0, Math.ceil(scrollTop + clientHeight - contentHeight));
}

type Slack = { px: number; content: number; view: number; stop: () => void };

const slack = new WeakMap<HTMLElement, Slack>();

const slackOf = (scroller: HTMLElement) => slack.get(scroller)?.px ?? 0;
const contentOf = (scroller: HTMLElement) => scroller.scrollHeight - slackOf(scroller);

function setSlack(scroller: HTMLElement, px: number): void {
  const held = slack.get(scroller);
  if (px <= 0) {
    held?.stop();
    return;
  }
  scroller.style.paddingBottom = `${px}px`;
  if (held) {
    Object.assign(held, { px, content: scroller.scrollHeight - px, view: scroller.clientHeight });
    return;
  }
  // The room only ever shrinks: scrolling back up gives it away, so no blank stretch stays reachable below the list.
  const onScroll = () => {
    const state = slack.get(scroller);
    if (!state) return;
    const next = slackFor(scroller.scrollTop, scroller.clientHeight, scroller.scrollHeight - state.px);
    if (next < state.px) setSlack(scroller, next);
  };
  // It was room for one toggle: once the list or its view changes size for any other reason (a search, a new row,
  // a resized window) the list goes back to its own length.
  const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
    const state = slack.get(scroller);
    if (state && (Math.abs(contentOf(scroller) - state.content) > 1 || scroller.clientHeight !== state.view)) state.stop();
  });
  const stop = () => {
    scroller.removeEventListener("scroll", onScroll);
    resized?.disconnect();
    scroller.style.paddingBottom = "";
    slack.delete(scroller);
  };
  scroller.addEventListener("scroll", onScroll, { passive: true });
  slack.set(scroller, { px, content: scroller.scrollHeight - px, view: scroller.clientHeight, stop });
  resized?.observe(scroller);
  for (const child of Array.from(scroller.children)) resized?.observe(child);
}

/** Notes where `element` sits on screen; the returned call, made once the change has been laid out (a layout effect),
 * scrolls its list so it sits there again. When rows below it went away near the end of the list, the browser would
 * pull everything down to fill the view; blank room under the list keeps it in place until the person scrolls up. */
export function holdOnScreen(element: HTMLElement): (() => void) | null {
  const scroller = scrollParent(element);
  if (!scroller) return null;
  const before = element.getBoundingClientRect().top;
  return () => {
    if (!element.isConnected) return;
    const target = scroller.scrollTop + element.getBoundingClientRect().top - before;
    setSlack(scroller, slackFor(target, scroller.clientHeight, scroller.scrollHeight - slackOf(scroller)));
    scroller.scrollTop = target;
  };
}
