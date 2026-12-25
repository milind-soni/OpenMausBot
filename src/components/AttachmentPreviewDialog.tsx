import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  ImageOff,
  LoaderCircle,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { smallPictureFirst } from "@/lib/small-picture";
import {
  canonicalDownloadFilename,
  previewKeyAction,
  wrappedImageIndex,
  type PreviewImage,
} from "./AttachmentPreview";
import { CopyImageButton } from "./CopyImageButton";
import { PREVIEW_ZOOM_MAX, usePreviewZoom } from "./preview-zoom";

export function AttachmentPreviewDialog({
  image,
  images,
  initialIndex = 0,
  onClose,
}: {
  image: PreviewImage;
  images?: PreviewImage[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const items = images?.length ? images : [image];
  const [index, setIndex] = useState(() => Math.min(Math.max(initialIndex, 0), items.length - 1));
  const activeIndex = Math.min(Math.max(index, 0), items.length - 1);
  const current = items[activeIndex] ?? image;
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const [loadedSources, setLoadedSources] = useState<Set<string>>(() => new Set());
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const zoom = usePreviewZoom();
  useLayoutEffect(() => zoom.reset(), [current.src, zoom.reset]);

  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  const navigate = useCallback((step: -1 | 1) => {
    setIndex((value) => wrappedImageIndex(Math.min(Math.max(value, 0), items.length - 1), step, items.length));
    setFailedSource(null);
  }, [items.length]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      const action = event.metaKey || event.ctrlKey || event.altKey ? null : previewKeyAction(event.key, items.length);
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        if (action === "close") closeRef.current();
        else if (action === "zoom-in") zoom.step(1);
        else if (action === "zoom-out") zoom.step(-1);
        else if (action === "zoom-reset") zoom.reset();
        else navigate(action === "previous" ? -1 : 1);
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      )];
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === dialog || document.activeElement === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
  }, [items.length, navigate, zoom.step, zoom.reset]);

  const loaded = loadedSources.has(current.src);
  const failed = failedSource === current.src;
  const small = smallPictureFirst(current.src);
  const retry = () => {
    setFailedSource(null);
    setLoadedSources((sources) => {
      const next = new Set(sources);
      next.delete(current.src);
      return next;
    });
    setAttempt((value) => value + 1);
  };

  return createPortal(
    <div
      ref={zoom.overlay}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("attach.previewAria", { name: current.name })}
        tabIndex={-1}
        className="animate-pop-in flex h-full max-h-[900px] w-full max-w-[1200px] flex-col overflow-hidden rounded-2xl border border-white/15 bg-black/70 shadow-2xl outline-none"
      >
        <header className="flex shrink-0 flex-col gap-1 border-b sm:flex-row sm:items-center sm:justify-between sm:gap-4 border-white/10 bg-black/45 px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium text-white">{current.name}</div>
            <div className="text-[11px] text-white/50">
              {items.length > 1
                ? t("attach.position", { index: activeIndex + 1, count: items.length })
                : t("attach.imagePreview")}
            </div>
          </div>
          <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
            <button
              type="button"
              onClick={zoom.scale === 1 ? undefined : () => zoom.step(-1)}
              aria-disabled={zoom.scale === 1}
              className="flex size-9 items-center justify-center rounded-lg text-white/65 hover:bg-white/10 hover:text-white aria-disabled:pointer-events-none aria-disabled:opacity-40"
              aria-label={t("attach.zoomOut")}
              title={t("attach.zoomOut")}
            >
              <ZoomOut size={17} />
            </button>
            <button
              type="button"
              onClick={zoom.scale === 1 ? undefined : zoom.reset}
              aria-disabled={zoom.scale === 1}
              className="h-9 min-w-12 rounded-lg px-1.5 text-[12px] tabular-nums text-white/65 hover:bg-white/10 hover:text-white aria-disabled:pointer-events-none"
              aria-label={t("attach.zoomReset")}
              title={t("attach.zoomReset")}
            >
              {Math.round(zoom.scale * 100)}%
            </button>
            <button
              type="button"
              onClick={zoom.scale >= PREVIEW_ZOOM_MAX ? undefined : () => zoom.step(1)}
              aria-disabled={zoom.scale >= PREVIEW_ZOOM_MAX}
              className="flex size-9 items-center justify-center rounded-lg text-white/65 hover:bg-white/10 hover:text-white aria-disabled:pointer-events-none aria-disabled:opacity-40"
              aria-label={t("attach.zoomIn")}
              title={t("attach.zoomIn")}
            >
              <ZoomIn size={17} />
            </button>
            <CopyImageButton key={current.src} src={current.src} name={current.name} />
            {current.downloadUrl && (
              <a
                href={current.downloadUrl}
                download={current.downloadName ?? canonicalDownloadFilename({ fallback: current.name, source: current.downloadUrl })}
                className="flex size-9 items-center justify-center rounded-lg text-white/65 hover:bg-white/10 hover:text-white"
                aria-label={t("attach.downloadAria", { name: current.name })}
                title={t("attach.download")}
              >
                <Download size={17} />
              </a>
            )}
            {current.openUrl && (
              <a
                href={current.openUrl}
                target="_blank"
                rel="noreferrer"
                className="flex size-9 items-center justify-center rounded-lg text-white/65 hover:bg-white/10 hover:text-white"
                aria-label={t("attach.openOriginalAria", { name: current.name })}
                title={t("attach.openOriginal")}
              >
                <ExternalLink size={17} />
              </a>
            )}
            <button
              onClick={onClose}
              className="flex size-9 items-center justify-center rounded-lg text-white/65 hover:bg-white/10 hover:text-white"
              aria-label={t("attach.close")}
            >
              <X size={19} />
            </button>
          </div>
        </header>
        <div ref={zoom.stage} className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-8">
          {!loaded && !failed && small && (
            <img src={small} alt="" aria-hidden="true" draggable={false} className="absolute inset-4 h-[calc(100%-2rem)] w-[calc(100%-2rem)] rounded-lg object-contain sm:inset-8 sm:h-[calc(100%-4rem)] sm:w-[calc(100%-4rem)]" />
          )}
          {!loaded && !failed && (
            <div className="absolute inset-4 flex animate-pulse motion-reduce:animate-none items-center justify-center rounded-xl bg-white/[0.055] sm:inset-8" role="status">
              <span className="flex items-center gap-2 text-[13px] text-white/55">
                <LoaderCircle size={17} className="animate-spin" /> {t("attach.imageLoading")}
              </span>
            </div>
          )}
          {failed ? (
            <div className="flex flex-col items-center gap-3 text-white/60" role="alert">
              <ImageOff size={34} />
              <span className="text-[13px]">{t("attach.imageFailed")}</span>
              <button
                type="button"
                onClick={retry}
                className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/10 px-3 py-1.5 text-[12px] text-white hover:bg-white/15"
              >
                <RotateCcw size={13} /> {t("chat.retry")}
              </button>
            </div>
          ) : (
            <img
              key={`${current.src}:${attempt}`}
              ref={zoom.image}
              style={zoom.style}
              draggable={false}
              src={current.src}
              alt={current.name}
              onLoad={() => setLoadedSources((sources) => new Set(sources).add(current.src))}
              onError={() => setFailedSource(current.src)}
              className={cn(
                "block max-h-full max-w-full rounded-lg object-contain shadow-2xl",
                !small && "transition-opacity duration-150",
                loaded ? "opacity-100" : "opacity-0",
              )}
            />
          )}
          {items.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => navigate(-1)}
                aria-label={t("attach.previous")}
                className="absolute left-2 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white/80 backdrop-blur-sm hover:bg-black/75 hover:text-white sm:left-4"
              >
                <ChevronLeft size={21} />
              </button>
              <button
                type="button"
                onClick={() => navigate(1)}
                aria-label={t("attach.next")}
                className="absolute right-2 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white/80 backdrop-blur-sm hover:bg-black/75 hover:text-white sm:right-4"
              >
                <ChevronRight size={21} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

