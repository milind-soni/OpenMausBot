import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Copy, Download, ExternalLink, Eye, Maximize2, PanelRight, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { canCopyImage, copyImage } from "@/lib/copy-image";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { canonicalDownloadFilename, wrappedImageIndex } from "../AttachmentPreview";
import { hostVideo, useVideoEntry } from "./media-element";
import { mediaKey, type MediaPaneItem } from "./media-item";
import { registerMediaSurface, useLiveMediaItem, useMediaSurfaces, type MediaComment, type MediaController, type MediaEdit, type MediaSurface } from "./media-surface";
import { MediaViewer } from "./MediaViewer";

export const VIEW_SURFACE: MediaSurface = { id: "view", label: "media.view", Icon: Eye, Component: MediaViewer };
registerMediaSurface(VIEW_SURFACE);

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const ENTER_MS = 280;
const LEAVE_MS = 170;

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

/**
 * The media tab: an image or clip from a message, beside the chat or filling the window, one switch apart.
 *
 * The surface (viewer now, an editor later, see media-surface.ts) draws into one detached element that moves between
 * the side slot and the full-screen slot; a clip's <video> is the chat's own (media-element.ts). Moving them within one
 * task never takes them out of the document, so a playing clip keeps playing and an image keeps its pixels: no reload, no
 * second request. Any host (today's file pane, the side chat's tabs tomorrow) only has to render
 * <MediaPaneContent item onClose />; the file pane also hands it its header to fill, so there is one row of buttons.
 */
export function MediaPaneContent({
  item: opened, onClose, full: fullProp, startFull = false, onFullChange, docked = true, canDock = true, headerSlot,
  autoFocus = false, origin, onSendComment, onApplyEdit, onPreferredWidth,
}: {
  item: MediaPaneItem;
  /** Closes the tab entirely. */
  onClose: () => void;
  /** Full view, when the host keeps it (the file pane keeps it in its store); otherwise the tab keeps its own. */
  full?: boolean;
  startFull?: boolean;
  onFullChange?: (full: boolean) => void;
  /** False for a full view with no pane behind it: leaving it docks (canDock) or closes. */
  docked?: boolean;
  canDock?: boolean;
  /** The host's header to fill with the title and buttons; without one the tab draws its own. */
  headerSlot?: HTMLElement | null;
  /** Just opened by the person: the stage takes the keys (F, arrows, + − 0, Z). */
  autoFocus?: boolean;
  /** What was clicked, for the full view to grow out of. */
  origin?: HTMLElement | null;
  onSendComment?: (comment: MediaComment) => void;
  onApplyEdit?: (edit: MediaEdit) => void;
  onPreferredWidth?: (width: number | undefined) => void;
}) {
  const [ownFull, setOwnFull] = useState(startFull || !docked);
  const full = fullProp ?? ownFull;
  const { item: live, revision } = useLiveMediaItem(opened);
  const images = live.kind === "image" && live.images && live.images.length > 1 ? live.images : null;
  const [index, setIndex] = useState(() => images && live.kind === "image" ? Math.max(0, images.findIndex((image) => image.src === live.image.src)) : 0);
  const item: MediaPaneItem = useMemo(
    () => images && live.kind === "image" ? { ...live, image: images[index] ?? live.image } : live,
    [images, index, live],
  );
  const surfaces = useMediaSurfaces(item);
  const [surfaceId, setSurfaceId] = useState(() => surfaces.find((entry) => entry.defaultFor?.(item))?.id ?? "view");
  const surface = surfaces.find((entry) => entry.id === surfaceId) ?? surfaces.find((entry) => entry.id === "view") ?? VIEW_SURFACE;
  // Surfaces switched away from stay mounted (hidden), so an editor's draft survives a look at the original.
  const [visited, setVisited] = useState<readonly string[]>([surface.id]);
  if (!visited.includes(surface.id)) setVisited([...visited, surface.id]);
  useEffect(() => { onPreferredWidth?.(surface.preferredWidth); }, [onPreferredWidth, surface.preferredWidth]);

  const video = useVideoEntry(item.kind === "video" ? mediaKey(item) : "");
  const dirty = useRef(false);
  const requestClose = useCallback(() => {
    if (dirty.current && !window.confirm(t("media.discardEdits"))) return;
    onClose();
  }, [onClose]);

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
  const opener = useRef<HTMLElement | null>(null);
  const leaving = useRef(false);

  // The full view lingers for its fade out; `shownFull` is what is on screen.
  const [shownFull, setShownFull] = useState(full);
  if (full && !shownFull) setShownFull(true);
  useEffect(() => {
    if (full || !shownFull) return;
    const layer = backdrop.current;
    if (!animates(layer)) { setShownFull(false); return; }
    const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: "ease-out", fill: "forwards" });
    let done = false;
    const finish = () => { if (!done) { done = true; setShownFull(false); } };
    fade.finished.then(finish, finish);
    // An animation that never reports back (a hidden tab) must not hold the full view open.
    const timer = setTimeout(finish, LEAVE_MS + 100);
    return () => { clearTimeout(timer); fade.cancel(); finish(); };
  }, [full, shownFull]);

  const focusStage = useCallback(() => {
    host.querySelector<HTMLElement>("[data-media-stage][tabindex], [data-media-stage] video")?.focus({ preventScroll: true });
  }, [host]);

  useLayoutEffect(() => {
    const toFull = shownFull || !docked;
    const slot = toFull ? fullSlot.current : sideSlot.current;
    if (!slot || host.parentElement === slot) return;
    const wasPlaced = host.isConnected;
    const media = mediaIn(host);
    const from = wasPlaced ? media?.getBoundingClientRect()
      : origin?.isConnected ? (origin.querySelector("img, video") ?? origin).getBoundingClientRect() : undefined;
    slot.appendChild(host);
    if (toFull && animates(backdrop.current)) backdrop.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
    // The first placement beside the chat rides in with the pane; every other move grows or settles from where it was.
    if (toFull || wasPlaced) flip(mediaIn(host), from);
  });

  useEffect(() => {
    if (autoFocus) focusStage();
  }, [autoFocus, focusStage]);

  useEffect(() => {
    if (!full) return;
    opener.current = document.activeElement instanceof HTMLElement && !host.contains(document.activeElement) ? document.activeElement : null;
    focusStage();
    // Escape leaves full view wherever focus went (a click on the backdrop, a blurred page), as the lightbox does.
    // A key the tab already handled (focus inside it) arrives here prevented.
    const onWindowKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      leaveFull();
    };
    window.addEventListener("keydown", onWindowKey);
    return () => {
      window.removeEventListener("keydown", onWindowKey);
      if (docked && sideSlot.current?.isConnected) requestAnimationFrame(focusStage);
      else if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    };
    // leaveFull reads the latest props through setFull.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full]);

  // Leaving the pane: the frame it showed stays in it while it slides out (the stage itself has gone back to the chat).
  useLayoutEffect(() => () => {
    if (!sideSlot.current?.contains(host)) return;
    const media = mediaIn(host);
    const ghost = media instanceof HTMLImageElement ? media.cloneNode() as HTMLImageElement : host.querySelector<HTMLImageElement>("[data-media-stage] img[aria-hidden]")?.cloneNode() as HTMLImageElement | undefined;
    if (!ghost) return;
    ghost.removeAttribute("style");
    ghost.className = "absolute inset-0 m-auto max-h-full max-w-full object-contain";
    queueMicrotask(() => { if (host.isConnected) host.append(ghost); });
  }, [host]);

  const setFull = (next: boolean) => {
    if (fullProp === undefined) setOwnFull(next);
    onFullChange?.(next);
  };
  const leaveFull = () => {
    if (docked || canDock) { setFull(false); return; }
    closeAnimated();
  };
  const closeAnimated = () => {
    if (leaving.current) return;
    if (dirty.current && !window.confirm(t("media.discardEdits"))) return;
    const layer = backdrop.current;
    if (!shownFull || !animates(layer)) { onClose(); return; }
    leaving.current = true;
    const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: "ease-out", fill: "forwards" });
    let done = false;
    const finish = () => { if (!done) { done = true; onClose(); } };
    fade.finished.then(finish, finish);
    setTimeout(finish, LEAVE_MS + 100);
  };

  const navigate = images ? (step: -1 | 1) => setIndex((value) => wrappedImageIndex(value, step, images.length)) : undefined;
  const name = item.kind === "image" ? item.image.name : item.file.name;
  const download = item.kind === "image"
    ? item.image.downloadUrl ? { href: item.image.downloadUrl, name: item.image.downloadName ?? canonicalDownloadFilename({ fallback: name, source: item.image.downloadUrl }) } : null
    : video?.source ? { href: video.source, name } : null;
  const openUrl = item.kind === "image" ? item.image.openUrl : undefined;

  const mountVideo = useCallback((container: HTMLElement) => item.kind === "video" ? hostVideo(mediaKey(item), container) : () => {}, [item]);
  const controllerFor = (active: boolean): MediaController => ({
    item, revision, full, active, mountVideo,
    element: () => mediaIn(host),
    time: () => { const element = mediaIn(host); return element instanceof HTMLVideoElement ? element.currentTime : 0; },
    overlay,
    headerActions: full ? fullActions : sideActions,
    setDirty: (value) => { dirty.current = value; },
    onSendComment,
    onApplyEdit,
  });
  useLayoutEffect(() => {
    if (overlay.parentElement !== host) host.append(overlay);
  });

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true']")) return;
    const onVideo = target instanceof HTMLVideoElement;
    if (event.key === "f" || event.key === "F") {
      if (full && !docked && !canDock) return;
      event.preventDefault();
      if (full) leaveFull(); else setFull(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (full) leaveFull(); else requestClose();
    } else if (navigate && !onVideo && event.key === "ArrowLeft") { event.preventDefault(); navigate(-1); }
    else if (navigate && !onVideo && event.key === "ArrowRight") { event.preventDefault(); navigate(1); }
  };

  const actions = (dark: boolean): ReactNode => (
    <>
      {images && (
        <>
          <button type="button" className={toolButton(dark)} aria-label={t("attach.previous")} title={t("attach.previous")} onClick={() => navigate?.(-1)}><ChevronLeft size={16} /></button>
          <span className={cn("min-w-9 text-center text-[11px] tabular-nums", dark ? "text-white/60" : "text-ink-secondary")}>{t("attach.position", { index: index + 1, count: images.length })}</span>
          <button type="button" className={toolButton(dark)} aria-label={t("attach.next")} title={t("attach.next")} onClick={() => navigate?.(1)}><ChevronRight size={16} /></button>
        </>
      )}
      {surfaces.length > 1 && surfaces.map((entry) => (
        <button key={entry.id} type="button" aria-pressed={entry.id === surface.id} className={cn(toolButton(dark), entry.id === surface.id && (dark ? "bg-white/15 text-white" : "bg-ink/[0.08] text-ink"))}
          aria-label={t(entry.label as never) || entry.label} title={t(entry.label as never) || entry.label} onClick={() => setSurfaceId(entry.id)}>
          <entry.Icon size={15} />
        </button>
      ))}
      <span ref={dark ? setFullActions : setSideActions} className="contents" />
      {item.kind === "image" && <CopyImage key={item.image.src} src={item.image.src} name={name} dark={dark} />}
      {openUrl && (
        <a href={openUrl} target="_blank" rel="noreferrer" className={toolButton(dark)} aria-label={t("attach.openOriginalAria", { name })} title={t("attach.openOriginal")}><ExternalLink size={15} /></a>
      )}
      {download && (
        <a href={download.href} download={download.name} className={toolButton(dark)} aria-label={t("attach.downloadAria", { name })} title={t("attach.download")}><Download size={15} /></a>
      )}
      {full ? (
        (docked || canDock) && <button type="button" className={toolButton(dark)} aria-label={t("media.showBeside")} title={`${t("media.showBeside")} (F)`} onClick={leaveFull}><PanelRight size={16} /></button>
      ) : (
        <button type="button" className={toolButton(dark)} aria-label={t("media.fullView")} title={`${t("media.fullView")} (F)`} onClick={() => setFull(true)}><Maximize2 size={15} /></button>
      )}
    </>
  );
  const title = (dark: boolean) => (
    <h2 dir="auto" title={name} className={cn("min-w-0 flex-1 truncate font-semibold", dark ? "text-[13px] font-medium text-white" : "text-[17px] text-ink")}>{name}</h2>
  );
  const sideHeader = docked && (
    <>
      {title(false)}
      {actions(false)}
      <button type="button" className="ui-icon-button shrink-0" aria-label={t("attach.besideClose")} title={t("attach.besideClose")} onClick={requestClose}><X size={16} /></button>
    </>
  );

  return (
    <div data-media-pane={item.kind} onKeyDown={onKeyDown} className={cn("flex min-h-0 flex-1 flex-col", !docked && "contents")}>
      {docked && (headerSlot ? createPortal(sideHeader, headerSlot) : headerSlot === undefined && <div className="flex shrink-0 items-center gap-1 pb-2">{sideHeader}</div>)}
      {docked && (
        <div ref={sideSlot} className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-inset/60">
          {full && (
            <button type="button" onClick={() => setFull(false)} className="flex size-full items-center justify-center gap-2 text-[12px] text-ink-secondary hover:text-ink">
              <Maximize2 size={14} /> {t("media.inFullView")}
            </button>
          )}
        </div>
      )}
      {(shownFull || !docked) && createPortal(
        // No blur behind it: a blur over a moving chat (and under a playing clip) costs every frame.
        <div ref={backdrop} className="fixed inset-0 z-[70] flex bg-black/95"
          onMouseDown={(event) => { if (event.target === event.currentTarget) leaveFull(); }}>
          <div role="dialog" aria-modal="true" aria-label={t("media.fullAria", { name })} tabIndex={-1}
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
      {createPortal(surfaces.filter((entry) => visited.includes(entry.id)).map((entry) => (
        <div key={entry.id} className={entry.id === surface.id ? "contents" : "hidden"}>
          <entry.Component item={item} full={full} onNavigate={navigate} controller={controllerFor(entry.id === surface.id)} />
        </div>
      )), host)}
    </div>
  );
}

function CopyImage({ src, name, dark }: { src: string; name: string; dark: boolean }) {
  const { state, copy } = useCopyFeedback(src, copyImage);
  if (!canCopyImage()) return null;
  const label = state === "copied" ? t("attach.imageCopied") : state === "failed" ? t("attach.copyImageFailed") : t("attach.copyImage");
  return (
    <button type="button" onClick={copy} className={cn(toolButton(dark), state === "failed" && (dark ? "text-red-300" : "text-danger"))}
      aria-label={state === "idle" ? t("attach.copyImageAria", { name }) : label} title={label}>
      {state === "copied" ? <Check size={15} /> : <Copy size={15} />}
    </button>
  );
}

const toolButton = (dark: boolean) => cn(
  "flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
  dark ? "text-white/70 hover:bg-white/10 hover:text-white" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
);

function trapTab(event: KeyboardEvent<HTMLElement>, dialog: HTMLElement | null): void {
  if (event.key !== "Tab" || !dialog) return;
  const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href], video, [tabindex]:not([tabindex="-1"])')];
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}
