import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Download, Eye, Maximize2, PanelRight, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { canonicalDownloadFilename, wrappedImageIndex } from "../AttachmentPreview";
import type { MediaPaneItem } from "./media-item";
import { registerMediaSurface, useMediaSurfaces, type MediaSurface } from "./media-surface";
import { MediaViewer } from "./MediaViewer";

export const VIEW_SURFACE: MediaSurface = { id: "view", label: "media.view", Icon: Eye, Component: MediaViewer };
registerMediaSurface(VIEW_SURFACE);

/**
 * The media tab: an image or clip from a message, beside the chat or filling the window, one switch apart.
 *
 * The surface (viewer now, an editor later, see media-surface.ts) draws into one detached element that moves between
 * the side slot and the full-screen slot. Moving it within one task never takes it out of the document, so a playing clip
 * keeps playing and an image keeps its pixels: no reload, no second request. Any host (today's file pane, the side chat's
 * tabs tomorrow) only has to render <MediaPaneContent item onClose />.
 */
export function MediaPaneContent({ item: opened, onClose, startFull = false }: {
  item: MediaPaneItem;
  /** Closes the tab entirely (the full view's X). */
  onClose: () => void;
  startFull?: boolean;
}) {
  const [full, setFull] = useState(startFull);
  const images = opened.kind === "image" && opened.images && opened.images.length > 1 ? opened.images : null;
  const [index, setIndex] = useState(() => images && opened.kind === "image" ? Math.max(0, images.findIndex((image) => image.src === opened.image.src)) : 0);
  const item: MediaPaneItem = useMemo(
    () => images && opened.kind === "image" ? { ...opened, image: images[index] ?? opened.image } : opened,
    [images, index, opened],
  );
  const surfaces = useMediaSurfaces(item);
  const [surfaceId, setSurfaceId] = useState("view");
  const surface = surfaces.find((entry) => entry.id === surfaceId) ?? surfaces.find((entry) => entry.id === "view") ?? VIEW_SURFACE;
  const Surface = surface.Component;

  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "flex size-full min-h-0 flex-col";
    return element;
  });
  const sideSlot = useRef<HTMLDivElement>(null);
  const fullSlot = useRef<HTMLDivElement>(null);
  const fullDialog = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const slot = full ? fullSlot.current : sideSlot.current;
    if (slot && host.parentElement !== slot) slot.appendChild(host);
  }, [full, host]);
  useEffect(() => () => host.remove(), [host]);

  useEffect(() => {
    if (!full) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    fullDialog.current?.focus({ preventScroll: true });
    // Escape leaves full view wherever focus went (a click on the backdrop, a blurred page), as the lightbox does.
    // A key the tab already handled (focus inside it) arrives here prevented.
    const onWindowKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setFull(false);
    };
    window.addEventListener("keydown", onWindowKey);
    return () => {
      window.removeEventListener("keydown", onWindowKey);
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    };
  }, [full]);

  const navigate = images ? (step: -1 | 1) => setIndex((value) => wrappedImageIndex(value, step, images.length)) : undefined;
  const name = item.kind === "image" ? item.image.name : item.file.name;
  const download = item.kind === "image" && item.image.downloadUrl
    ? { href: item.image.downloadUrl, name: item.image.downloadName ?? canonicalDownloadFilename({ fallback: name, source: item.image.downloadUrl }) }
    : null;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true']")) return;
    const onVideo = target instanceof HTMLVideoElement;
    if (event.key === "f" || event.key === "F") { event.preventDefault(); setFull((value) => !value); }
    else if (event.key === "Escape" && full) { event.preventDefault(); event.stopPropagation(); setFull(false); }
    else if (navigate && !onVideo && event.key === "ArrowLeft") { event.preventDefault(); navigate(-1); }
    else if (navigate && !onVideo && event.key === "ArrowRight") { event.preventDefault(); navigate(1); }
  };

  const toolbar = (inFull: boolean) => (
    <div className="flex shrink-0 items-center gap-1">
      {images && (
        <>
          <button type="button" className={toolButton(inFull)} aria-label={t("attach.previous")} title={t("attach.previous")} onClick={() => navigate?.(-1)}><ChevronLeft size={16} /></button>
          <span className={cn("min-w-10 text-center text-[11px] tabular-nums", inFull ? "text-white/60" : "text-ink-secondary")}>{t("attach.position", { index: index + 1, count: images.length })}</span>
          <button type="button" className={toolButton(inFull)} aria-label={t("attach.next")} title={t("attach.next")} onClick={() => navigate?.(1)}><ChevronRight size={16} /></button>
        </>
      )}
      {surfaces.length > 1 && surfaces.map((entry) => (
        <button key={entry.id} type="button" aria-pressed={entry.id === surface.id} className={cn(toolButton(inFull), entry.id === surface.id && (inFull ? "bg-white/15 text-white" : "bg-ink/[0.08] text-ink"))}
          aria-label={t(entry.label as never) || entry.label} title={t(entry.label as never) || entry.label} onClick={() => setSurfaceId(entry.id)}>
          <entry.Icon size={15} />
        </button>
      ))}
      {download && (
        <a href={download.href} download={download.name} className={toolButton(inFull)} aria-label={t("attach.downloadAria", { name })} title={t("attach.download")}><Download size={15} /></a>
      )}
      {inFull ? (
        <>
          <button type="button" className={toolButton(true)} aria-label={t("media.showBeside")} title={`${t("media.showBeside")} (F)`} onClick={() => setFull(false)}><PanelRight size={16} /></button>
          <button type="button" className={toolButton(true)} aria-label={t("attach.close")} title={t("attach.close")} onClick={onClose}><X size={18} /></button>
        </>
      ) : (
        <button type="button" className={toolButton(false)} aria-label={t("media.fullView")} title={`${t("media.fullView")} (F)`} onClick={() => setFull(true)}><Maximize2 size={15} /></button>
      )}
    </div>
  );

  return (
    <div data-media-pane={item.kind} onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-end">{toolbar(false)}</div>
      <div ref={sideSlot} className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-inset/60">
        {full && (
          <button type="button" onClick={() => setFull(false)} className="flex size-full items-center justify-center gap-2 text-[12px] text-ink-secondary hover:text-ink">
            <Maximize2 size={14} /> {t("media.inFullView")}
          </button>
        )}
      </div>
      {full && createPortal(
        <div className="fixed inset-0 z-[70] flex bg-black/90 backdrop-blur-sm" onKeyDown={onKeyDown}
          onMouseDown={(event) => { if (event.target === event.currentTarget) setFull(false); }}>
          <div ref={fullDialog} role="dialog" aria-modal="true" aria-label={t("media.fullAria", { name })} tabIndex={-1}
            onKeyDown={(event) => trapTab(event, fullDialog.current)}
            className="animate-pop-in flex min-h-0 flex-1 flex-col outline-none motion-reduce:animate-none">
            <header className="flex shrink-0 items-center gap-3 px-4 py-3">
              <div dir="auto" title={name} className="min-w-0 flex-1 truncate text-[13px] font-medium text-white">{name}</div>
              {toolbar(true)}
            </header>
            <div ref={fullSlot} className="relative flex min-h-0 flex-1 flex-col px-3 pb-3 sm:px-8 sm:pb-8" />
          </div>
        </div>,
        document.body,
      )}
      {createPortal(<Surface item={item} full={full} onNavigate={navigate} />, host)}
    </div>
  );
}

const toolButton = (inFull: boolean) => cn(
  "flex size-8 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
  inFull ? "text-white/70 hover:bg-white/10 hover:text-white" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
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
