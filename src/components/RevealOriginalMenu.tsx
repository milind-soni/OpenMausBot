// Right-click on a file a bot attached shows the original it was copied from in Finder or the file manager, never the
// app's own copy: an original that moved or is gone says so. Only the desktop app on the computer that holds the file
// offers it; a phone, the web or a window connected to another computer gets no menu. The menu also shows the full
// path, copies it and opens the file in its default app. A chat link to a file on this computer gets the same menu.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Copy, ExternalLink, FolderOpen } from "lucide-react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { MENU_ITEM, MENU_NOTE, MENU_SEPARATOR, MENU_SHEET } from "./menu-recipe";

const REVEALABLE_PATH = /^(?:\/(?!\/)|[a-zA-Z]:[\\/])/;
const ITEM_CLASS = `${MENU_ITEM} text-ink hover:bg-menu-hover [&>svg]:text-ink-secondary`;
// A long path scrolls inside three whole lines instead of stretching the menu; the padding stays outside the scroll.
const PATH_CLASS = "max-h-12 select-text overflow-y-auto break-all";
const VIEWPORT_MARGIN = 8;

type Reveal = NonNullable<NonNullable<Window["ogb"]>["revealInFolder"]>;

function revealBridge(): Reveal | undefined {
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  return ogb?.remoteClient?.active ? undefined : ogb?.revealInFolder;
}

type OpenFolder = NonNullable<NonNullable<Window["ogb"]>["openFolder"]>;

/** Opens a linked folder in Finder or Explorer on the desktop app that holds it; false lets the caller fall back. */
export async function openLinkedFolder(folderPath: string, open: OpenFolder | undefined = openFolderBridge()): Promise<boolean> {
  if (!open || !REVEALABLE_PATH.test(folderPath)) return false;
  try {
    return await open(folderPath) === "opened";
  } catch {
    return false;
  }
}

function openFolderBridge(): OpenFolder | undefined {
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  return ogb?.remoteClient?.active ? undefined : ogb?.openFolder;
}

type OpenInApp = NonNullable<NonNullable<Window["ogb"]>["openFileInApp"]>;

function openInAppBridge(): OpenInApp | undefined {
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  return ogb?.remoteClient?.active ? undefined : ogb?.openFileInApp;
}

/** Empty when opened; otherwise what to tell the person. The desktop app decides which kinds of file may open. */
export async function openFileInApp(filePath: string, open: OpenInApp): Promise<string> {
  try {
    const result = await open(filePath);
    return result === "opened" ? "" : t(result === "blocked" ? "attach.openBlocked" : "attach.openFailed");
  } catch {
    return t("attach.openFailed");
  }
}

export function canRevealOriginal(source: string | undefined, reveal: Reveal | undefined = revealBridge()): source is string {
  return Boolean(reveal) && typeof source === "string" && REVEALABLE_PATH.test(source);
}

export function revealOriginalLabel(platform: string | undefined): string {
  return t(platform === "darwin" ? "attach.showInFinder" : "attach.showInFolder");
}

/** Empty when shown; otherwise what to tell the person. */
export async function revealOriginal(source: string, reveal: Reveal): Promise<string> {
  try {
    const result = await reveal(source);
    return result === "shown" ? "" : t(result === "missing" ? "attach.originalMissing" : "attach.revealFailed");
  } catch {
    return t("attach.revealFailed");
  }
}

function CopyPathButton({ path }: { path: string }) {
  const { state, copy } = useCopyFeedback(path);
  return (
    <button type="button" onClick={copy} className={ITEM_CLASS}>
      <Copy size={16} />
      <span aria-live="polite">{t(state === "copied" ? "attach.pathCopied" : state === "failed" ? "common.copyFailed" : "attach.copyPath")}</span>
    </button>
  );
}

export function useRevealOriginalMenu() {
  const [at, setAt] = useState<{ left: number; top: number; source: string; opening: number; problem?: string } | null>(null);
  const openings = useRef(0);
  const menuRef = useRef<HTMLDivElement>(null);
  // Escape or a successful reveal removes the menu while its button has focus: give focus back to where it was.
  const returnFocus = useRef<HTMLElement | null>(null);
  const closeAndRestoreFocus = () => {
    setAt(null);
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target?.isConnected) target.focus();
  };
  // The menu opens where the click was; one too tall for the space below moves up until its bottom edge shows.
  useLayoutEffect(() => {
    const height = menuRef.current?.getBoundingClientRect().height;
    if (!at || !height) return;
    const top = Math.max(VIEWPORT_MARGIN, Math.min(at.top, window.innerHeight - VIEWPORT_MARGIN - height));
    if (top !== at.top) setAt({ ...at, top });
  }, [at]);
  useEffect(() => {
    if (!at) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const close = (event: Event) => { if (!(event.target instanceof Node && menuRef.current?.contains(event.target))) setAt(null); };
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("scroll", close, true); };
  }, [at]);
  const reveal = revealBridge();
  const openInApp = openInAppBridge();
  const label = revealOriginalLabel(typeof window === "undefined" ? undefined : window.ogb?.platform);
  // An answer for an earlier opening of the menu changes nothing: not the menu, its focus or its message.
  const finish = (opening: number, problem: string) => {
    if (opening !== openings.current) return;
    if (!problem && menuRef.current?.contains(document.activeElement)) return closeAndRestoreFocus();
    setAt((current) => current?.opening !== opening ? current : problem ? { ...current, problem } : null);
  };
  const show = async (source: string, opening: number) =>
    finish(opening, reveal ? await revealOriginal(source, reveal) : t("attach.revealFailed"));
  const openIt = async (source: string, opening: number) =>
    finish(opening, openInApp ? await openFileInApp(source, openInApp) : t("attach.openFailed"));
  return {
    /** Spread onto the element that holds one attachment. */
    targetProps: (source: string | undefined) => !canRevealOriginal(source, reveal) ? {} : {
      onContextMenu: (event: MouseEvent<HTMLElement>) => {
        event.preventDefault();
        event.stopPropagation();
        const active = document.activeElement;
        returnFocus.current = active instanceof HTMLElement && active !== document.body ? active : event.currentTarget;
        setAt({ left: Math.max(8, Math.min(event.clientX, window.innerWidth - 268)), top: Math.max(8, Math.min(event.clientY, window.innerHeight - (openInApp ? 146 : 110))), source, opening: ++openings.current });
      },
    },
    menu: at && createPortal(
      <div ref={menuRef} role="group" aria-label={label} style={{ left: at.left, top: at.top }}
        className={cn("fixed z-50 w-[260px]", MENU_SHEET)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeAndRestoreFocus(); } }}>
        <div className={cn(MENU_NOTE, "shrink-0")}><p dir="ltr" title={at.source} className={PATH_CLASS}>{at.source}</p></div>
        <div role="separator" className={MENU_SEPARATOR} />
        {openInApp && (
          <button type="button" onClick={() => void openIt(at.source, at.opening)} title={at.source} className={ITEM_CLASS}>
            <ExternalLink size={16} />{t("attach.openInApp")}
          </button>
        )}
        <button type="button" onClick={() => void show(at.source, at.opening)} title={at.source} className={ITEM_CLASS}>
          <FolderOpen size={16} />{label}
        </button>
        <CopyPathButton key={at.opening} path={at.source} />
        {at.problem && <p role="alert" className="px-2 pb-1 text-[13px] leading-[18px] text-danger">{at.problem}</p>}
      </div>,
      document.body,
    ),
  };
}
