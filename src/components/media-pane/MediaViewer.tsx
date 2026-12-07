import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Film, ImageOff, LoaderCircle, RotateCcw } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { loadMessageVideo } from "../AttachmentGallery";
import { PREVIEW_ZOOM_MAX, wheelPixels, zoomAtPoint, type PreviewZoom } from "../preview-zoom";
import { claimPlayer, mediaKey, readPlayback, rememberPlayback } from "./media-item";
import type { MediaSurfaceProps } from "./media-surface";

const FITTED: PreviewZoom = { scale: 1, x: 0, y: 0 };
const STEP_ZOOM = 2.5;

/** The default surface of the media tab: an image you can zoom and pan, or a clip that carries on where it was. */
export function MediaViewer({ item, full }: MediaSurfaceProps) {
  return item.kind === "image"
    ? <ImageStage key={item.image.src} src={item.image.src} name={item.image.name} full={full} />
    : <VideoStage key={mediaKey(item)} item={item} />;
}

/** Zoom keeps the point under the pointer still; drag pans once zoomed; double click or Z toggles a close look. */
export function ImageStage({ src, name, full }: { src: string; name: string; full: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const [zoom, setZoom] = useState(FITTED);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const drag = useRef<{ id: number; x: number; y: number; from: PreviewZoom } | null>(null);
  // A new stage size (beside <-> full) refits: the old offsets were for the old box.
  useLayoutEffect(() => setZoom(FITTED), [full]);

  const pointIn = useCallback((clientX: number, clientY: number) => {
    const area = stage.current!.getBoundingClientRect();
    const img = picture.current!;
    return { x: clientX - area.left - img.offsetLeft, y: clientY - area.top - img.offsetTop };
  }, []);

  useEffect(() => {
    const area = stage.current;
    if (!area) return;
    // React's wheel listener is passive; this one must stop the page (and pinch) zooming instead.
    const onWheel = (event: WheelEvent) => {
      if (!picture.current) return;
      event.preventDefault();
      const deltaY = wheelPixels(event, area.clientHeight);
      if (deltaY === 0) return;
      setZoom((current) => zoomAtPoint(current, deltaY, pointIn(event.clientX, event.clientY)));
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    return () => area.removeEventListener("wheel", onWheel);
  }, [pointIn]);

  const zoomTo = (scale: number, point?: { x: number; y: number }) => {
    const img = picture.current;
    if (!img) return;
    const at = point ?? { x: img.offsetWidth / 2, y: img.offsetHeight / 2 };
    setZoom((current) => {
      const next = Math.min(PREVIEW_ZOOM_MAX, Math.max(1, scale));
      if (next === 1) return FITTED;
      const ratio = next / current.scale;
      return { scale: next, x: at.x - (at.x - current.x) * ratio, y: at.y - (at.y - current.y) * ratio };
    });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (zoom.scale === 1 || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, from: zoom };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from || from.id !== event.pointerId) return;
    setZoom({ ...from.from, x: from.from.x + event.clientX - from.x, y: from.from.y + event.clientY - from.y });
  };
  const endDrag = () => { drag.current = null; };

  const style: CSSProperties | undefined = zoom.scale === 1 ? undefined
    : { transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`, transformOrigin: "0 0" };

  return (
    <div
      ref={stage}
      data-media-stage="image"
      tabIndex={0}
      aria-label={t("media.stageImage", { name })}
      onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomTo(zoom.scale * 1.5); }
        else if (event.key === "-" || event.key === "_") { event.preventDefault(); zoomTo(zoom.scale / 1.5); }
        else if (event.key === "0") { event.preventDefault(); setZoom(FITTED); }
        else if (event.key === "z" || event.key === "Z") { event.preventDefault(); zoomTo(zoom.scale > 1 ? 1 : STEP_ZOOM); }
      }}
      onDoubleClick={(event) => zoomTo(zoom.scale > 1 ? 1 : STEP_ZOOM, pointIn(event.clientX, event.clientY))}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className={cn(
        "relative flex size-full min-h-0 touch-none select-none items-center justify-center overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60",
        zoom.scale > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
      )}
    >
      {state === "loading" && (
        <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 text-[13px] text-ink-secondary">
          <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" /> {t("attach.imageLoading")}
        </div>
      )}
      {state === "failed" ? (
        <div role="alert" className="flex flex-col items-center gap-3 text-ink-secondary">
          <ImageOff size={30} />
          <span className="text-[13px]">{t("attach.imageFailed")}</span>
          <button type="button" className="ui-button inline-flex items-center gap-1.5 text-[12px]" onClick={() => { setState("loading"); setAttempt((n) => n + 1); }}>
            <RotateCcw size={13} /> {t("chat.retry")}
          </button>
        </div>
      ) : (
        <img
          key={`${src}:${attempt}`}
          ref={picture}
          src={src}
          alt={name}
          draggable={false}
          decoding="async"
          fetchPriority="high"
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
          style={style}
          className={cn(
            "block max-h-full max-w-full object-contain transition-opacity duration-150 motion-reduce:transition-none",
            state === "ready" ? "opacity-100" : "opacity-0",
            drag.current ? "" : "will-change-transform",
          )}
        />
      )}
      {zoom.scale > 1 && (
        <span aria-live="polite" className="pointer-events-none absolute bottom-3 start-3 rounded-full bg-black/55 px-2 py-0.5 text-[11px] tabular-nums text-white">
          {Math.round(zoom.scale * 100)}%
        </span>
      )}
    </div>
  );
}

/** A clip loads its first frame at once (metadata only), seeks to where it was in the chat and plays on if it was
 * playing. Its place is remembered on pause, on every few seconds of play and when it leaves, so the next copy (inline,
 * beside, full) takes over from there. */
function VideoStage({ item }: { item: Extract<MediaSurfaceProps["item"], { kind: "video" }> }) {
  const key = mediaKey(item);
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let made: string | null = null;
    setError("");
    loadMessageVideo(item.file, item.message, controller.signal).then((loaded) => {
      if (controller.signal.aborted) return;
      made = typeof loaded === "string" ? null : URL.createObjectURL(loaded);
      setSource(made ?? (loaded as string));
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : t("attach.videoUnavailable"));
    });
    return () => {
      controller.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [item.file, item.message, attempt]);

  useEffect(() => {
    const element = video.current;
    if (!element || !source) return;
    const release = claimPlayer(key, element);
    const save = () => rememberPlayback(key, { time: element.currentTime, playing: !element.paused && !element.ended });
    let last = 0;
    const onTime = () => { if (Math.abs(element.currentTime - last) >= 1) { last = element.currentTime; save(); } };
    element.addEventListener("pause", save);
    element.addEventListener("play", save);
    element.addEventListener("seeked", save);
    element.addEventListener("timeupdate", onTime);
    return () => {
      save();
      element.removeEventListener("pause", save);
      element.removeEventListener("play", save);
      element.removeEventListener("seeked", save);
      element.removeEventListener("timeupdate", onTime);
      release();
    };
  }, [key, source]);

  const resume = () => {
    const element = video.current;
    const at = readPlayback(key);
    if (!element || !at) return;
    if (at.time > 0 && at.time < (element.duration || Infinity)) element.currentTime = at.time;
    if (at.playing) void element.play().catch(() => undefined);
  };

  if (error) {
    return (
      <div role="alert" data-media-stage="video" className="flex size-full flex-col items-center justify-center gap-3 p-4 text-center text-ink-secondary">
        <Film size={28} />
        <span className="text-[13px]">{error}</span>
        <button type="button" className="ui-button inline-flex items-center gap-1.5 text-[12px]" onClick={() => setAttempt((n) => n + 1)}>
          <RotateCcw size={13} /> {t("chat.retry")}
        </button>
      </div>
    );
  }
  return (
    <div data-media-stage="video" className="relative flex size-full min-h-0 items-center justify-center bg-black">
      {!source && (
        <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 text-[13px] text-white/70">
          <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" /> {t("attach.videoLoading")}
        </div>
      )}
      {source && (
        <video
          ref={video}
          src={source}
          poster={item.poster}
          controls
          playsInline
          preload="metadata"
          aria-label={t("attach.previewVideo", { name: item.file.name })}
          onLoadedMetadata={resume}
          onError={() => setError(t("attach.videoUnavailable"))}
          className="block max-h-full max-w-full outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
        />
      )}
    </div>
  );
}
