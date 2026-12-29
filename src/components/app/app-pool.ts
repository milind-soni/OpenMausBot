// When the pool is full, the frame seen least recently is torn down first and only then does the new one
// mount, so the count of live frames never goes over. A pool that keeps what is in view goes over it only by
// what is in view at once.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export const APP_POOL_LIMITS = {
  live: 3,
  /** Pages in the reply keep their own frames, and more than this while more are in view (a screen holds four or five). */
  liveFit: 8,
  /** A row this close to the viewport counts as visible (px). */
  marginPx: 300,
  /** A page in the reply mounts this far ahead of the transcript's view (px), so it is drawn before it is scrolled to. */
  fitMarginPx: 900,
  /** Only this many of a thread's newest app rows mount by themselves. */
  autoMountNewest: 20,
} as const;

export interface AppPoolMember {
  evict(): Promise<void>;
}

interface SlotRequest {
  key: string;
  member: AppPoolMember;
  resolve(granted: boolean): void;
}

interface Slot {
  member: AppPoolMember;
  visible: boolean;
  /** When the row was last in view: now while it is, else when it left. */
  seenAt: number;
}

export interface AppPool {
  /** Resolves once there is room, or false when the request was withdrawn. */
  acquire(key: string, member: AppPoolMember): Promise<boolean>;
  seen(key: string, visible: boolean): void;
  release(key: string): void;
  live(): string[];
}

export function createAppPool(options: { limit?: number; now?: () => number; keepInView?: boolean } = {}): AppPool {
  const limit = Math.max(1, options.limit ?? APP_POOL_LIMITS.live);
  const now = options.now ?? (() => Date.now());
  const keepInView = options.keepInView === true;
  const slots = new Map<string, Slot>();
  const waiting: SlotRequest[] = [];
  /** Keys being torn down to make room: they still count. */
  const leaving = new Set<string>();
  const visibility = new Map<string, { visible: boolean; at: number }>();

  /** The slot to give up: a row out of view, the one that left it longest
   * ago; else, unless those are kept, the visible one that came into view first. */
  const victim = (except: ReadonlySet<string>): string | undefined => {
    let best: string | undefined;
    let bestScore = Infinity;
    for (const [key, slot] of slots) {
      if (except.has(key) || leaving.has(key) || (keepInView && slot.visible)) continue;
      const score = (slot.visible ? 1e15 : 0) + slot.seenAt;
      if (score < bestScore) { best = key; bestScore = score; }
    }
    return best;
  };

  const grant = (request: SlotRequest) => {
    waiting.splice(waiting.indexOf(request), 1);
    const seen = visibility.get(request.key);
    slots.set(request.key, { member: request.member, visible: seen?.visible ?? true, seenAt: seen?.at ?? now() });
    request.resolve(true);
  };
  /** A frame being torn down still holds its slot, against its own next request too. */
  const ready = () => waiting.filter((request) => !leaving.has(request.key));

  const pump = () => {
    for (const request of ready()) {
      if (slots.size >= limit) break;
      grant(request);
    }
    // Make room: one teardown per frame over the limit not already covered by one.
    const asking = new Set(waiting.map((entry) => entry.key));
    let over = slots.size + waiting.length - leaving.size - limit;
    for (; over > 0; over -= 1) {
      const key = victim(asking);
      if (!key) break;
      leaving.add(key);
      void slots.get(key)!.member.evict().catch(() => {}).finally(() => {
        leaving.delete(key);
        slots.delete(key);
        pump();
      });
    }
    if (!keepInView) return;
    // Every frame left is in view: another row in view is drawn beside them, one drawn ahead waits.
    for (const request of ready()) {
      if (over <= 0) break;
      if (!visibility.get(request.key)?.visible) continue;
      grant(request);
      over -= 1;
    }
  };

  return {
    acquire(key, member) {
      if (slots.has(key) && !leaving.has(key)) {
        slots.get(key)!.member = member;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        const existing = waiting.findIndex((entry) => entry.key === key);
        if (existing !== -1) waiting.splice(existing, 1)[0]!.resolve(false);
        waiting.push({ key, member, resolve });
        pump();
      });
    },
    seen(key, visible) {
      const at = now();
      visibility.set(key, { visible, at });
      const slot = slots.get(key);
      if (slot) { slot.visible = visible; slot.seenAt = at; }
      if (keepInView && !visible) pump();
    },
    release(key) {
      const index = waiting.findIndex((entry) => entry.key === key);
      if (index !== -1) waiting.splice(index, 1)[0]!.resolve(false);
      visibility.delete(key);
      if (leaving.has(key)) return;
      if (slots.delete(key)) pump();
    },
    live: () => [...slots.keys()],
  };
}

export const appPool: AppPool = createAppPool();
/** Pages in the reply, apart from the other apps: one in view is never torn down for another. */
export const fitAppPool: AppPool = createAppPool({ limit: APP_POOL_LIMITS.liveFit, keepInView: true });

/** `auto` rows ask for a frame each time they come into view; the others only when the person asks (`open`). */
export function useAppPoolSlot(args: {
  key: string;
  target: RefObject<HTMLElement | null>;
  auto: boolean;
  evict(): Promise<void>;
  pool?: AppPool;
  /** Counts as in view wherever the row is, e.g. while its page is open in the chat's page pane. */
  held?: boolean;
  /** Watch against the transcript's own scroller with this margin, instead of the window (whose margin the scroller
   * clips away). */
  scrollerMarginPx?: number;
}): { live: boolean; open(): void; close(): void } {
  const pool = args.pool ?? appPool;
  const { key, target, auto } = args;
  const margin = args.scrollerMarginPx;
  const [live, setLive] = useState(false);
  const evictRef = useRef(args.evict);
  evictRef.current = args.evict;
  const member = useRef<AppPoolMember>({
    evict: async () => {
      await evictRef.current();
      setLive(false);
    },
  });
  const request = useRef(0);
  const held = Boolean(args.held);
  const heldRef = useRef(held);
  heldRef.current = held;
  const inView = useRef(false);

  const open = useCallback(() => {
    const ask = ++request.current;
    void pool.acquire(key, member.current).then((granted) => {
      if (granted && ask === request.current) setLive(true);
    });
  }, [pool, key]);

  const close = useCallback(() => {
    request.current += 1;
    pool.release(key);
    setLive(false);
  }, [pool, key]);

  useEffect(() => {
    const element = target.current;
    if (!element) return;
    // Without IntersectionObserver the row counts as in view.
    if (typeof IntersectionObserver === "undefined") {
      pool.seen(key, true);
      if (auto) open();
      return;
    }
    let wasNear = false;
    const scroller = margin === undefined ? null : element.closest<HTMLElement>(".glass-scroller");
    const seen = (visible: boolean) => {
      inView.current = visible;
      pool.seen(key, visible || heldRef.current);
    };
    const near = new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      // Against the scroller, the margin only says when to draw ahead; what the pool keeps is said by the view itself.
      if (!scroller) seen(visible);
      // Ask on the way in only: a frame torn down while in view (the pool
      // needed its slot) waits for the next time it is scrolled to.
      if (visible && !wasNear && auto) open();
      wasNear = visible;
    }, scroller ? { root: scroller, rootMargin: `${margin}px 0px` } : { rootMargin: `${APP_POOL_LIMITS.marginPx}px 0px` });
    near.observe(element);
    // A row drawn ahead but not yet in view is the first the pool gives up, before any the person can see; one it gave up
    // asks again on its way into view, since it never left the margin.
    const view = scroller ? new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      seen(visible);
      if (visible && auto) open();
    }, { root: scroller }) : null;
    view?.observe(element);
    return () => { near.disconnect(); view?.disconnect(); };
  }, [pool, key, target, auto, open, margin]);

  // Untouched until first held, so rows that are never held keep the observer's word alone.
  const wasHeld = useRef(false);
  useEffect(() => {
    if (held) pool.seen(key, true);
    else if (wasHeld.current) pool.seen(key, inView.current);
    wasHeld.current = held;
  }, [pool, key, held]);

  useEffect(() => () => {
    request.current += 1;
    pool.release(key);
  }, [pool, key]);

  return { live, open, close };
}
