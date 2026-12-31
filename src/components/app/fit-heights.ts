// The heights pages in the reply said for themselves in this browser, so a page opens at its own height when it is
// drawn again: after a reload, when the pool lends its frame back, on scrolling back to it. Nothing is measured anywhere
// else: a page nobody has seen here yet loads unseen and goes in once its frame says its size.
//
// A height holds for one page document at one width, in one skin, theme and font, at one text size; any of those changing
// is a different entry. Kept in memory and in this browser's storage (per viewer, best effort: storage may be missing or
// refuse, and then only memory holds them). Cleared with the rest of the rows' memory at sign-out.
import { readColorScheme } from "@/lib/color-scheme";
import { PAGE_IN_REPLY_MAX_HEIGHT } from "../../../shared/app-frame/page-rules";

const STORAGE_KEY = "omb.fitHeights.v1";
/** Entries kept, the least recently used dropped first. */
export const FIT_HEIGHTS_KEPT = 400;
/** Writes to storage wait this long after the last change, so a page that reports often costs one write. */
const SAVE_DELAY_MS = 500;

export interface FitLook {
  /** The skin, light or dark, the theme worn over the skin and the font a page is given, e.g. "stock:dark::Inter". */
  theme: string;
  /** The root font size in px. */
  fontPx: number;
}

export function fitHeightKey(doc: string, width: number, look: FitLook): string {
  return `${doc}|${Math.round(width)}|${look.theme}|${Math.round(look.fontPx * 100) / 100}`;
}

/** The look the reply is drawn in now, read off the document root. */
export function currentFitLook(root: HTMLElement | null = typeof document === "undefined" ? null : document.documentElement): FitLook {
  if (!root) return { theme: "", fontPx: 16 };
  let fontPx = 16, font = "";
  try {
    const style = getComputedStyle(root);
    fontPx = parseFloat(style.fontSize) || 16;
    font = style.getPropertyValue("--font-sans").split(",")[0]!.trim();
  } catch {}
  return { theme: [root.getAttribute("data-skin") ?? "", readColorScheme(root), root.getAttribute("data-theme") ?? "", font].join(":"), fontPx };
}

type Store = Pick<Storage, "getItem" | "setItem">;

export interface FitHeights {
  get(key: string): number | undefined;
  set(key: string, height: number): void;
  clear(): void;
}

export function createFitHeights(options: { storage?: () => Store | null; kept?: number; saveDelayMs?: number } = {}): FitHeights {
  const kept = options.kept ?? FIT_HEIGHTS_KEPT;
  const storage = options.storage ?? (() => { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } });
  const delay = options.saveDelayMs ?? SAVE_DELAY_MS;
  let entries: Map<string, number> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const load = (): Map<string, number> => {
    if (entries) return entries;
    entries = new Map();
    try {
      const raw = storage()?.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as unknown : null;
      if (Array.isArray(parsed)) {
        for (const pair of parsed.slice(-kept)) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "number" && pair[1] > 0 && pair[1] <= PAGE_IN_REPLY_MAX_HEIGHT) entries.set(pair[0], pair[1]);
        }
      }
    } catch {}
    return entries;
  };

  const save = () => {
    timer = undefined;
    try { storage()?.setItem(STORAGE_KEY, JSON.stringify([...load()])); } catch {}
  };

  return {
    get(key) {
      const map = load();
      const height = map.get(key);
      if (height === undefined) return undefined;
      map.delete(key);
      map.set(key, height);
      return height;
    },
    set(key, height) {
      if (!(height > 0) || height > PAGE_IN_REPLY_MAX_HEIGHT) return;
      const map = load();
      if (map.get(key) === height) return;
      map.delete(key);
      map.set(key, Math.ceil(height));
      while (map.size > kept) map.delete(map.keys().next().value!);
      if (timer === undefined) {
        timer = setTimeout(save, delay);
        (timer as { unref?: () => void }).unref?.();
      }
    },
    clear() {
      entries = new Map();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      try { storage()?.setItem(STORAGE_KEY, "[]"); } catch {}
    },
  };
}

export const fitHeights = createFitHeights();
