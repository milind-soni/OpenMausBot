import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Copy, Download, ExternalLink, Eye, Maximize2, MoreHorizontal, PanelRight, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { canCopyImage, copyImage } from "@/lib/copy-image";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { canonicalDownloadFilename, wrappedImageIndex, type PreviewImage } from "../AttachmentPreview";
import { captureStill, hostVideo, useVideoEntry, videoHostConnected } from "./media-element";
import { mediaKey, type MediaPaneItem } from "./media-item";
import { registerMediaSurface, useMediaSurfaces, type MediaController, type MediaSurface } from "./media-surface";
import { MediaViewer } from "./MediaViewer";

export const VIEW_SURFACE: MediaSurface = { id: "view", label: "media.view", Icon: Eye, Component: MediaViewer };
registerMediaSurface(VIEW_SURFACE);

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const ENTER_MS = 280;
const LEAVE_MS = 170;
/** Below this the pane's header keeps the title readable by folding copy, open and download into one menu. The pane's
 * default 400 px keeps the full row; its narrowest (360 px) folds. */
const ROOMY_HEADER = 380;

function reducedMotion(): boolean {
  return document.documentElement.dataset.reducedMotion === "true" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}
const animates = (element: Element | null | undefined): element is HTMLElement => Boolean(element && typeof (element as HTMLElement).animate === "function" && !reducedMotion());

/** Moves `element` from where it was (`from`) to where it is now on the compositor: the picture grows out of the place it
 * was clicked in, or settles back into it. */
function flip(element: HTMLElement | null, from: DOMRect | undefined): void {
  if (!animates(element) || !from || from.width <= 0) return;
  const to = element.getBoundingClientRect();
  if (to.width <= 0) return;
  const scale = from.width / to.width;
  element.animate(
    [{ transformOrigin: "0 0", transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${scale})` }, { transformOrigin: "0 0", transform: "none" }],
    { duration: ENTER_MS, easing: EASE },
  );
}

const mediaIn = (root: Element | null) => root?.querySelector<HTMLImageElement | HTMLVideoElement>("[data-media-stage] img:not([aria-hidden]), [data-media-stage] video") ?? null;
/** The stage sits in a portal placed inside another of this tab's portals (the pane's body, the full view on the page),
 * so React hands the tab some key events once per portal: each is acted on once. */
const handled = new WeakSet<Event>();
function firstTime(event: { nativeEvent: Event }): boolean {
  if (handled.has(event.nativeEvent)) return false;
  handled.add(event.nativeEvent);
  return true;
}
const typing = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])"));

/**
 * The media tab: an image or clip from a message, beside the chat or filling the window, one switch apart.
 *
 * The surface (viewer now, an editor later, see media-surface.ts) draws into one detached element that moves between
 * the side slot and the full-screen slot; a clip's <video> is the chat's own (media-element.ts). Moving them within one
 * task never takes them out of the document, so a playing clip keeps playing and an image keeps its pixels: no reload, no
 * second request. Any host (today's file pane, the side chat's tabs tomorrow) only has to render
 * <MediaPaneContent item onClose />; the file pane also hands it its header to fill and its body to show the stage in, so
 * the tab stays mounted while the pane comes and goes.
 */
export function MediaPaneContent({
  item: opened, onClose, full: fullProp, startFull = false, onFullChange, docked = true, canDock = true, headerSlot,
  autoFocus = false, origin, onPreferredWidth, sideContainer, guardLeave, away = false,
}: {
  item: MediaPaneItem;
  /** Closes the tab entirely. */
  onClose: () => void;
  /** Full view, when the host keeps it (the file pane keeps it in its store); otherwise the tab keeps its own. */
  full?: boolean;
  startFull?: boolean;
  onFullChange?: (full: boolean) => void;
  /** False for a full view with no pane behind it: Escape and the backdrop close it; Show beside (or F) docks it. */
  docked?: boolean;
  canDock?: boolean;
  /** The host's header to fill with the title and buttons; without one the tab draws its own. */
  headerSlot?: HTMLElement | null;
  /** Just opened by the person: the stage takes the keys (F, arrows, + − 0, Z). */
  autoFocus?: boolean;
  /** What was clicked, for the full view to grow out of. */
  origin?: HTMLElement | null;
  onPreferredWidth?: (width: number | undefined) => void;
  /** The host's pane body to put the side stage in (the file pane's aside). The tab stays mounted while the host adds or
   * removes that aside, so docking from full view keeps the picture, its position and any draft. */
  sideContainer?: HTMLElement | null;
  /** The host's leave check (file-preview.ts): replacing the tab, moving the chat to another conversation or another
   * panel taking the side ask the tab, which asks the person in place. */
  guardLeave?: (guard: { dirty: () => boolean; confirm: (proceed: () => void) => void }) => () => void;
  /** The app shows another view: nothing of the tab is on screen, but its surfaces (and a draft) stay mounted. */
  away?: boolean;
}) {
  const [ownFull, setOwnFull] = useState(startFull || !docked);
  const full = fullProp ?? ownFull;
  const images = opened.kind === "image" && opened.images && opened.images.length > 1 ? opened.images : null;
  const indexFor = (target: MediaPaneItem, list: readonly PreviewImage[] | null) => {
    if (!list || target.kind !== "image") return 0;
    if (typeof target.initialIndex === "number" && Number.isInteger(target.initialIndex)) {
      return Math.min(Math.max(target.initialIndex, 0), list.length - 1);
    }
    return Math.max(0, list.findIndex((image) => image.src === target.image.src));
  };
  const [prevOpened, setPrevOpened] = useState(opened);
  const [index, setIndex] = useState(() => indexFor(opened, images));
  if (prevOpened !== opened) {
    setPrevOpened(opened);
    setIndex(indexFor(opened, images));
  }
  const activeIndex = images ? Math.min(Math.max(index, 0), images.length - 1) : 0;
  const item: MediaPaneItem = useMemo(
    () => images && opened.kind === "image" ? { ...opened, image: images[activeIndex] ?? opened.image } : opened,
    [images, activeIndex, opened],
  );
  const surfaces = useMediaSurfaces(item);
  const [surfaceId, setSurfaceId] = useState(() => surfaces.find((entry) => entry.defaultFor?.(item))?.id ?? "view");
  const surface = surfaces.find((entry) => entry.id === surfaceId) ?? surfaces.find((entry) => entry.id === "view") ?? VIEW_SURFACE;
  // Surfaces switched away from stay mounted (hidden), so an editor's draft survives a look at the original.
  const [visited, setVisited] = useState<readonly string[]>([surface.id]);
  if (!visited.includes(surface.id)) setVisited([...visited, surface.id]);
  useEffect(() => { onPreferredWidth?.(surface.preferredWidth); }, [onPreferredWidth, surface.preferredWidth]);

  const video = useVideoEntry(item.kind === "video" ? mediaKey(item) : "");

  // Unsaved work per surface; any of it makes every way out ask first, here in the tab.
  const dirty = useRef(new Map<string, boolean>());
  const isDirty = useCallback(() => [...dirty.current.values()].some(Boolean), []);
  const [asking, setAsking] = useState<{ proceed: () => void } | null>(null);
  const ask = useCallback((proceed: () => void) => setAsking({ proceed }), []);
  useEffect(() => guardLeave?.({ dirty: isDirty, confirm: ask }), [guardLeave, isDirty, ask]);
  const discard = () => {
    const pending = asking;
    dirty.current.clear();
    setAsking(null);
    pending?.proceed();
  };
  const requestClose = useCallback(() => {
    if (isDirty()) { ask(onClose); return; }
    onClose();
  }, [onClose, isDirty, ask]);

  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "relative flex size-full min-h-0 flex-col";
    return element;
  });
  const [overlay] = useState(() => {
    const element = document.createElement("div");
    element.className = "pointer-events-none absolute inset-0 z-10 *:pointer-events-auto";
    element.dataset.mediaOverlay = "";
    return element;
  });
  const [sideActions, setSideActions] = useState<HTMLElement | null>(null);
  const [fullActions, setFullActions] = useState<HTMLElement | null>(null);
  const sideSlot = useRef<HTMLDivElement>(null);
  const fullSlot = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const shownBackdrop = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const closing = useRef<{ timer: ReturnType<typeof setTimeout>; fade: Animation } | null>(null);

  // The full view's backdrop lingers for its fade out after the stage has already gone back beside the chat.
  const [shownFull, setShownFull] = useState(full);
  if (full && !shownFull) setShownFull(true);
  useEffect(() => {
    if (full || !shownFull) return;
    const layer = backdrop.current;
    if (!animates(layer)) { setShownFull(false); return; }
    const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: "ease-out", fill: "forwards" });
    let done = false;
    const finish = () => { if (!done) { done = true; setShownFull(false); } };
    fade.finished.then(finish, () => undefined);
    // An animation that never reports back (a hidden tab) must not hold the full view open.
    const timer = setTimeout(finish, LEAVE_MS + 100);
    // Back into full view mid-fade: the same backdrop comes straight back, no remount and no flash.
    return () => { done = true; clearTimeout(timer); fade.cancel(); };
  }, [full, shownFull]);

  const focusStage = useCallback(() => {
    host.querySelector<HTMLElement>("[data-media-stage][tabindex], [data-media-stage] video")?.focus({ preventScroll: true });
  }, [host]);

  // The stage goes where the view is now (beside at once when leaving full view, while the empty backdrop fades behind
  // it), and grows or settles from where it was.
  useLayoutEffect(() => {
    if (away) return;
    const toFull = full || !docked;
    const slot = toFull ? fullSlot.current : sideSlot.current;
    if (!slot || host.parentElement === slot) return;
    const wasPlaced = host.isConnected;
    const media = mediaIn(host);
    const from = wasPlaced ? media?.getBoundingClientRect()
      : origin?.isConnected ? (origin.querySelector("img, video") ?? origin).getBoundingClientRect() : undefined;
    slot.appendChild(host);
    if (toFull && backdrop.current !== shownBackdrop.current) {
      shownBackdrop.current = backdrop.current;
      if (animates(backdrop.current)) backdrop.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
    }
    // The first placement beside the chat rides in with the pane; every other move grows or settles from where it was.
    if (toFull || wasPlaced) flip(mediaIn(host), from);
    // The host hands over its pane a moment after the tab mounts: the keys go to the stage once it is on screen.
    if (!wasPlaced && autoFocus) focusStage();
    // A clip's place is on the page only now: it moves in here, never through a detached node.
    if (item.kind === "video") videoHostConnected(mediaKey(item));
  });
  useLayoutEffect(() => { if (!shownFull) shownBackdrop.current = null; }, [shownFull]);

  useEffect(() => {
    if (autoFocus) focusStage();
  }, [autoFocus, focusStage]);

  useEffect(() => {
    if (!full || away) return;
    opener.current = document.activeElement instanceof HTMLElement && !host.contains(document.activeElement) ? document.activeElement : null;
    focusStage();
    // Escape leaves full view wherever focus went (a click on the backdrop, a blurred page), as the lightbox does; never
    // while the person types somewhere (a comment box), and a key the tab already handled arrives here prevented.
    const onWindowKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || typing(event.target)) return;
      event.preventDefault();
      latest.current.leaveFull();
    };
    window.addEventListener("keydown", onWindowKey);
    return () => {
      window.removeEventListener("keydown", onWindowKey);
      // Read now, not when full view began: a straight full view that docked gives the keys to the stage.
      if (latest.current.docked) requestAnimationFrame(focusStage);
      else if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    };
    // The latest docked and leaveFull come through `latest`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full, away]);

  // Leaving the pane: the frame it showed stays in it while it slides out (a clip's own element has gone back to the
  // chat, so a still of its frame stands in, never a black box).
  useLayoutEffect(() => () => {
    const slot = sideSlot.current;
    if (!slot?.contains(host) || !slot.parentElement) return;
    const media = mediaIn(host);
    let ghost: HTMLImageElement | null = null;
    if (media instanceof HTMLImageElement) ghost = media.cloneNode() as HTMLImageElement;
    else {
      const still = media instanceof HTMLVideoElement ? captureStill(media) : null;
      const poster = host.querySelector<HTMLImageElement>("[data-media-stage] img[aria-hidden]")?.src;
      if (still ?? poster) { ghost = document.createElement("img"); ghost.src = (still ?? poster)!; ghost.alt = ""; }
    }
    if (!ghost) return;
    ghost.removeAttribute("style");
    ghost.className = "absolute inset-0 m-auto max-h-full max-w-full object-contain";
    // The slot itself leaves with this tab's portal; a stand-in in its place stays in the pane for the slide.
    const stand = document.createElement("div");
    stand.className = slot.className;
    stand.append(ghost);
    slot.parentElement.insertBefore(stand, slot);
    // Not leaving after all (a development remount keeps the slot): nothing stays behind.
    queueMicrotask(() => { if (slot.isConnected) stand.remove(); });
  }, [host]);
  // A close still fading when the tab goes (replaced by another file) never closes what opened next.
  useEffect(() => () => {
    if (!closing.current) return;
    clearTimeout(closing.current.timer);
    closing.current.fade.cancel();
    closing.current = null;
  }, []);

  const setFull = (next: boolean) => {
    if (fullProp === undefined) setOwnFull(next);
    onFullChange?.(next);
  };
  /** Escape and the backdrop: back beside the chat when the pane is there, otherwise just close. Docking a full view
   * that never had a pane takes the explicit Show beside (or F). */
  const leaveFull = () => {
    if (docked) { setFull(false); return; }
    closeAnimated();
  };
  const showBeside = () => { if (docked || canDock) setFull(false); };
  // The window's Escape and the full view's leaving focus read these as they are now (the pane may have gone meanwhile).
  const latest = useRef({ docked, leaveFull });
  latest.current = { docked, leaveFull };
  const closeAnimated = () => {
    if (closing.current) return;
    if (isDirty()) { ask(closeAnimated); return; }
    const layer = backdrop.current;
    if (!shownFull || !animates(layer)) { onClose(); return; }
    const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: "ease-out", fill: "forwards" });
    const finish = () => {
      if (!closing.current) return;
      clearTimeout(closing.current.timer);
      closing.current = null;
      onClose();
    };
    closing.current = { fade, timer: setTimeout(finish, LEAVE_MS + 100) };
    fade.finished.then(finish, () => undefined);
  };

  // Stepping swaps the stage for the next picture's: the keys stay on it, so the next press steps again.
  const refocus = useRef(false);
  const navigate = images ? (step: -1 | 1) => {
    const go = () => {
      refocus.current = host.contains(document.activeElement);
      setIndex((value) => wrappedImageIndex(Math.min(Math.max(value, 0), images.length - 1), step, images.length));
    };
    // Another picture is another item: unsaved work asks first.
    if (isDirty()) { ask(go); return; }
    go();
  } : undefined;
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    focusStage();
  }, [index, focusStage]);
  const name = item.kind === "image" ? item.image.name : item.file.name;
  const download = item.kind === "image"
    ? item.image.downloadUrl ? { href: item.image.downloadUrl, name: item.image.downloadName ?? canonicalDownloadFilename({ fallback: name, source: item.image.downloadUrl }) } : null
    : video?.source ? { href: video.source, name } : null;
  // Open in a tab wherever the media has an address of its own (not a page-only blob or inline data).
  const openable = (url: string | undefined) => url && !/^(?:blob|data):/i.test(url) ? url : undefined;
  const openUrl = item.kind === "image"
    ? openable(item.image.openUrl) ?? openable(item.image.downloadUrl) ?? openable(item.image.src)
    : openable(video?.source);

  const mountVideo = useCallback((container: HTMLElement) => item.kind === "video" ? hostVideo(mediaKey(item), container) : () => {}, [item]);
  const controllerFor = (id: string, active: boolean): MediaController => ({
    item, full, active, mountVideo,
    overlay,
    headerActions: full ? fullActions : sideActions,
    setDirty: (value) => { dirty.current.set(id, value); },
  });
  useLayoutEffect(() => {
    if (overlay.parentElement !== host) host.append(overlay);
  });

  // A narrow pane folds copy, open and download into one menu so the title keeps its room.
  const [roomy, setRoomy] = useState(true);
  useLayoutEffect(() => {
    if (!headerSlot || typeof ResizeObserver !== "function") return;
    const read = () => setRoomy(headerSlot.clientWidth === 0 || headerSlot.clientWidth >= ROOMY_HEADER);
    const watch = new ResizeObserver(read);
    watch.observe(headerSlot);
    read();
    return () => watch.disconnect();
  }, [headerSlot]);

  /** A click in full view on nothing (the margin, the empty stage around the picture) leaves it, as a lightbox does. Never
   * on the picture, a control, another surface (an editor), or after a gesture the stage keeps for itself. */
  // Where the press began: the stage captures the pointer to drag, so a click on the picture lands on the stage itself.
  const pressedOn = useRef<Element | null>(null);
  const onEmptyClick = (event: MouseEvent<HTMLElement>) => {
    // Kept until the next press: one click can reach this handler more than once through the nested portals.
    const pressed = pressedOn.current;
    if ((!full && docked) || asking) return;
    const empty = (target: Element) => {
      if (!backdrop.current?.contains(target)) return false;
      if (target.closest("header, img:not([aria-hidden]), video, button, a, input, textarea, select, [role=menu], [role=alertdialog], [role=alert]")) return false;
      const surfaceOf = target.closest("[data-media-surface]");
      return !surfaceOf || surfaceOf.getAttribute("data-media-surface") === "view";
    };
    if (!empty(event.target as Element) || (pressed && !empty(pressed))) return;
    leaveFull();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!firstTime(event) || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (typing(event.target)) return;
    const target = event.target as HTMLElement;
    const onVideo = target instanceof HTMLVideoElement;
    if (asking) {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setAsking(null); }
      return;
    }
    if (event.key === "f" || event.key === "F") {
      if (full && !docked && !canDock) return;
      event.preventDefault();
      if (full) showBeside(); else setFull(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (full) leaveFull(); else requestClose();
    } else if (navigate && !onVideo && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      // Right-to-left, the next picture is to the left.
      const rtl = getComputedStyle(target).direction === "rtl";
      navigate((event.key === "ArrowRight") !== rtl ? 1 : -1);
    }
  };

  const fileActions = (dark: boolean, row = false): ReactNode[] => [
    item.kind === "image" && <CopyImage key="copy" src={item.image.src} name={name} dark={dark} row={row} />,
    openUrl && (
      <a key="open" href={openUrl} target="_blank" rel="noreferrer" role={row ? "menuitem" : undefined} className={row ? menuRow : toolButton(dark)} aria-label={t("attach.openOriginalAria", { name })} title={t("attach.openOriginal")}>
        <ExternalLink size={15} />{row && t("attach.openOriginal")}
      </a>
    ),
    download && (
      <a key="download" href={download.href} download={download.name} role={row ? "menuitem" : undefined} className={row ? menuRow : toolButton(dark)} aria-label={t("attach.downloadAria", { name })} title={t("attach.download")}>
        <Download size={15} />{row && t("attach.download")}
      </a>
    ),
  ].filter(Boolean);
  const actions = (dark: boolean): ReactNode => (
    <>
      {images && (
        <>
          <button type="button" className={toolButton(dark)} aria-label={t("attach.previous")} title={t("attach.previous")} onClick={() => navigate?.(-1)}><ChevronLeft size={16} className="rtl:rotate-180" /></button>
          <span className={cn("min-w-9 text-center text-[11px] tabular-nums", dark ? "text-white/60" : "text-ink-secondary")}>{t("attach.position", { index: activeIndex + 1, count: images.length })}</span>
          <button type="button" className={toolButton(dark)} aria-label={t("attach.next")} title={t("attach.next")} onClick={() => navigate?.(1)}><ChevronRight size={16} className="rtl:rotate-180" /></button>
        </>
      )}
      {surfaces.length > 1 && surfaces.map((entry) => (
        <button key={entry.id} type="button" aria-pressed={entry.id === surface.id} className={cn(toolButton(dark), entry.id === surface.id && (dark ? "bg-white/15 text-white" : "bg-ink/[0.08] text-ink"))}
          aria-label={t(entry.label as never) || entry.label} title={t(entry.label as never) || entry.label} onClick={() => setSurfaceId(entry.id)}>
          <entry.Icon size={15} />
        </button>
      ))}
      <span ref={dark ? setFullActions : setSideActions} className="contents" />
      {dark || roomy ? fileActions(dark) : <OverflowMenu name={name}>{fileActions(false, true)}</OverflowMenu>}
      {full ? (
        (docked || canDock) && <button type="button" className={toolButton(dark)} aria-label={t("media.showBeside")} title={`${t("media.showBeside")} (F)`} onClick={showBeside}><PanelRight size={16} /></button>
      ) : (
        <button type="button" className={toolButton(dark)} aria-label={t("media.fullView")} title={`${t("media.fullView")} (F)`} onClick={() => setFull(true)}><Maximize2 size={15} /></button>
      )}
    </>
  );
  const title = (dark: boolean) => (
    <h2 dir="auto" title={name} className={cn("min-w-0 flex-1 truncate font-semibold", dark ? "text-[13px] font-medium text-white" : "text-[17px] text-ink")}>{name}</h2>
  );
  const sidePart = (
    <div ref={sideSlot} className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-inset/60">
      {full && (
        <button type="button" onClick={() => setFull(false)} className="flex size-full items-center justify-center gap-2 text-[12px] text-ink-secondary hover:text-ink">
          <Maximize2 size={14} /> {t("media.inFullView")}
        </button>
      )}
    </div>
  );
  const sideHeader = docked && (
    <>
      {title(false)}
      {actions(false)}
      <button type="button" className="ui-icon-button shrink-0" aria-label={t("attach.besideClose")} title={t("attach.besideClose")} onClick={requestClose}><X size={16} /></button>
    </>
  );

  return (
    <div data-media-pane={item.kind} onKeyDown={onKeyDown} onPointerDownCapture={(event) => { pressedOn.current = event.target as Element; }} onClick={onEmptyClick} className={cn("flex min-h-0 flex-1 flex-col", (!docked || sideContainer !== undefined) && "contents")}>
      {!away && docked && (headerSlot ? createPortal(sideHeader, headerSlot) : headerSlot === undefined && <div className="flex shrink-0 items-center gap-1 pb-2">{sideHeader}</div>)}
      {!away && docked && (sideContainer === undefined ? sidePart : sideContainer && createPortal(sidePart, sideContainer))}
      {!away && (shownFull || !docked) && createPortal(
        // No blur behind it: a blur over a moving chat (and under a playing clip) costs every frame.
        <div ref={backdrop} className={cn("fixed inset-0 z-[70] flex bg-black/95", !full && docked && "pointer-events-none")}>
          <div role="dialog" aria-modal={full || !docked} aria-hidden={!full && docked ? true : undefined} aria-label={t("media.fullAria", { name })} tabIndex={-1}
            onKeyDown={(event) => trapTab(event, event.currentTarget)}
            className="flex min-h-0 flex-1 flex-col outline-none">
            <header className="flex shrink-0 items-center gap-1 px-4 py-3">
              {title(true)}
              {actions(true)}
              <button type="button" className={toolButton(true)} aria-label={t("attach.close")} title={t("attach.close")} onClick={closeAnimated}><X size={18} /></button>
            </header>
            <div ref={fullSlot} className="relative flex min-h-0 flex-1 flex-col px-3 pb-3 sm:px-8 sm:pb-8" />
          </div>
        </div>,
        document.body,
      )}
      {createPortal(
        <>
          {surfaces.filter((entry) => visited.includes(entry.id)).map((entry) => (
            <div key={entry.id} data-media-surface={entry.id} className={entry.id === surface.id ? "contents" : "hidden"}>
              <entry.Component item={item} full={full} onNavigate={navigate} controller={controllerFor(entry.id, entry.id === surface.id)} />
            </div>
          ))}
          {asking && <LeaveConfirm onDiscard={discard} onKeep={() => { setAsking(null); focusStage(); }} />}
        </>,
        host,
      )}
    </div>
  );
}

/** Asked in the tab itself (not a browser prompt) before unsaved work goes. */
function LeaveConfirm({ onDiscard, onKeep }: { onDiscard: () => void; onKeep: () => void }) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { keep.current?.focus({ preventScroll: true }); }, []);
  return (
    <div role="alertdialog" aria-label={t("media.discardEdits")} className="absolute inset-x-3 top-3 z-30 flex flex-wrap items-center gap-2 rounded-xl bg-panel px-3 py-2 text-ink shadow-2xl">
      <span className="min-w-0 flex-1 text-[13px]">{t("media.discardEdits")}</span>
      <button ref={keep} type="button" className="ui-button ui-button-sm" onClick={onKeep}>{t("media.keepEditing")}</button>
      <button type="button" className="ui-button ui-button-sm text-danger" onClick={onDiscard}>{t("media.discard")}</button>
    </div>
  );
}

function OverflowMenu({ name, children }: { name: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away, true);
    root.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  return (
    <span ref={root} className="relative flex shrink-0"
      onKeyDown={(event) => { if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); root.current?.querySelector("button")?.focus(); } }}
      onClick={(event) => { if (open && (event.target as Element).closest("[role=menuitem]")) setOpen(false); }}>
      <button type="button" className={toolButton(false)} aria-haspopup="menu" aria-expanded={open} aria-label={t("media.moreAria", { name })} title={t("chat.more")} onClick={() => setOpen((value) => !value)}>
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <span role="menu" className="absolute end-0 top-full z-30 mt-1 flex min-w-44 flex-col rounded-xl border border-hairline/40 bg-panel p-1 shadow-xl">
          {children}
        </span>
      )}
    </span>
  );
}

function CopyImage({ src, name, dark, row = false }: { src: string; name: string; dark: boolean; row?: boolean }) {
  const { state, copy } = useCopyFeedback(src, copyImage);
  if (!canCopyImage()) return null;
  const label = state === "copied" ? t("attach.imageCopied") : state === "failed" ? t("attach.copyImageFailed") : t("attach.copyImage");
  return (
    <button type="button" onClick={copy} role={row ? "menuitem" : undefined} className={cn(row ? menuRow : toolButton(dark), state === "failed" && (dark ? "text-red-300" : "text-danger"))}
      aria-label={state === "idle" ? t("attach.copyImageAria", { name }) : label} title={label}>
      {state === "copied" ? <Check size={15} /> : <Copy size={15} />}{row && label}
    </button>
  );
}

const toolButton = (dark: boolean) => cn(
  "flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
  dark ? "text-white/70 hover:bg-white/10 hover:text-white" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
);
const menuRow = "flex h-8 items-center gap-2 rounded-lg px-2 text-start text-[13px] text-ink hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06] focus-visible:outline-none";

const trapped = new WeakSet<Event>();
function trapTab(event: KeyboardEvent<HTMLElement>, dialog: HTMLElement | null): void {
  if (event.key !== "Tab" || !dialog || trapped.has(event.nativeEvent)) return;
  trapped.add(event.nativeEvent);
  const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href], video, [tabindex]:not([tabindex="-1"])')];
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}
