/** A filled password or code that may still be on the page at `url`. Page scripts there are refused for `ms`; with
 * `clear`, until `clear` has emptied it, run once `ms` pass. */
export interface SecretHold {
  url: string;
  ms: number;
  clear?: () => Promise<void>;
  /** The tab it was typed in, where a browser names its tabs: a page in any other tab neither meets nor ends the hold. */
  tab?: string;
  /** An embedded document can survive a change in the tab's displayed URL. */
  wholeTab?: boolean;
  /** The document (the Chrome driver's loader id) the secret was typed into. With it the hold follows that document
   * rather than the address: a same-document URL change (pushState, replaceState) keeps refusing, and a new document
   * ends the hold. */
  document?: string;
}

type Hold = { url: string; until: number; clears: boolean; tab: string | null; wholeTab?: boolean; document?: string; timer?: NodeJS.Timeout };

export const SECRET_ON_PAGE = "A saved password was just filled on this page, so agent_browser_eval is refused here for now. Submit the form or open another page first; to read this page, use agent_browser_snapshot or agent_browser_get_text.";
const CLEAR_RETRY_MS = 1_000;
/** About half a minute of retries for a clear that could not run; then the hold goes by the tab's address and stays. */
const CLEAR_RETRIES = 30;

/** Per browser session, the page a fill left a secret on. `runClear` runs a clear in the browser's lane and says whether
 * it ran. */
export class SecretHolds {
  private readonly holds = new Map<string, Set<Hold>>();
  /** Per session, how many secrets are being typed now, and the room captures running meanwhile (set once typing starts). */
  private readonly typists = new Map<string, number>();
  private readonly watching = new Map<string, Set<{ typed: boolean }>>();
  private readonly runClear: (session: string, clear: () => Promise<void>) => Promise<boolean>;

  constructor(runClear: (session: string, clear: () => Promise<void>) => Promise<boolean>) {
    this.runClear = runClear;
  }

  hold(session: string, held: SecretHold): void {
    const holds = this.active(session) ?? new Set<Hold>();
    const hold: Hold = { url: held.url, until: Date.now() + held.ms, clears: Boolean(held.clear), tab: held.tab ?? null, wholeTab: held.wholeTab, ...(held.document !== undefined ? { document: held.document } : {}) };
    this.holds.set(session, holds.add(hold));
    if (held.clear) this.scheduleClear(session, hold, held.clear, held.ms);
  }

  private scheduleClear(session: string, hold: Hold, clear: () => Promise<void>, delay: number, retries = 0): void {
    hold.timer = setTimeout(async () => {
      hold.timer = undefined;
      const ran = await this.runClear(session, clear).catch(() => false);
      if (!this.holds.get(session)?.has(hold)) return;
      if (ran) this.remove(session, hold);
      else if (retries < CLEAR_RETRIES) this.scheduleClear(session, hold, clear, CLEAR_RETRY_MS, retries + 1);
      else {
        // Stop reaching into the browser every second. The hold stays, now only for the page the secret was filled on:
        // the password may still be there, so room pictures stay refused until the browser closes.
        const where = hold.wholeTab ? "an embedded login" : "a login form";
        hold.wholeTab = false;
        console.warn(`browser ${session}: could not clear a password filled in ${where} after ${CLEAR_RETRIES} retries; holding its page`);
      }
    }, delay);
    hold.timer.unref();
  }

  private remove(session: string, hold: Hold): void {
    const holds = this.holds.get(session);
    if (holds?.delete(hold) && !holds.size) this.holds.delete(session);
  }

  private active(session: string): Set<Hold> | undefined {
    const holds = this.holds.get(session);
    for (const hold of holds ?? []) {
      if (!hold.clears && Date.now() >= hold.until) this.remove(session, hold);
    }
    return this.holds.get(session);
  }

  /** Fails closed: a page whose address or document cannot be read counts as the page that holds the secret. */
  async refuses(session: string, pageUrl: () => Promise<string>, tab?: string, document?: () => string | null): Promise<boolean> {
    const holds = this.active(session);
    if (!holds) return false;
    let url: string | undefined;
    for (const hold of holds) {
      if (hold.tab !== null && tab !== undefined && tab !== hold.tab) continue;
      if (hold.wholeTab) return true;
      if (hold.document !== undefined) {
        const current = document?.() ?? null;
        if (current === null || current === hold.document) return true;
      } else {
        url ??= await pageUrl();
        if (!url || url.split("#", 1)[0] === hold.url.split("#", 1)[0]) return true;
      }
      if (!hold.clears && (tab ?? null) === hold.tab) this.remove(session, hold);
    }
    return false;
  }

  drop(session: string, tab?: string): void {
    for (const hold of this.holds.get(session) ?? []) {
      if (tab !== undefined && hold.tab !== tab) continue;
      clearTimeout(hold.timer);
      this.remove(session, hold);
    }
  }

  /** Typing a secret: room captures that overlap it are dropped, also when it leaves no hold. Set a hold inside `fn`. */
  async typing<T>(session: string, fn: () => Promise<T>): Promise<T> {
    this.typists.set(session, (this.typists.get(session) ?? 0) + 1);
    for (const watch of this.watching.get(session) ?? []) watch.typed = true;
    try {
      return await fn();
    } finally {
      const left = (this.typists.get(session) ?? 1) - 1;
      if (left > 0) this.typists.set(session, left); else this.typists.delete(session);
    }
  }

  /** Room observers only receive fresh pictures, and none while a filled secret may remain or is being typed. */
  async roomFrame<T>(session: string, capture: () => Promise<T>): Promise<T> {
    if (this.roomRefused(session)) throw new Error("A filled secret may still be on the page.");
    const watch = { typed: false };
    const watching = this.watching.get(session) ?? new Set();
    this.watching.set(session, watching.add(watch));
    try {
      const frame = await capture();
      if (watch.typed || this.roomRefused(session)) throw new Error("A filled secret may still be on the page.");
      return frame;
    } finally {
      watching.delete(watch);
      if (watching.size === 0 && this.watching.get(session) === watching) this.watching.delete(session);
    }
  }

  /** A hold without a clear ends at its time, as `refuses` treats it; one with a clear lasts until the clear has run. */
  private roomRefused(session: string): boolean {
    if (this.typists.has(session)) return true;
    return this.active(session) !== undefined;
  }

  sessions(): string[] {
    return [...this.holds.keys()];
  }
}
