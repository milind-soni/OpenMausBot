import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Film, ImageOff, LoaderCircle, Play, RotateCcw } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { loadMessageVideo } from "../AttachmentGallery";
import { PREVIEW_ZOOM_MAX, wheelPixels, zoomAtPoint, type PreviewZoom } from "../preview-zoom";
import { claimVideo, ensureVideo, lastStill, playNow, shownIn, useVideoEntry } from "./media-element";
import { mediaKey } from "./media-item";
import type { MediaSurfaceProps } from "./media-surface";

const FITTED: PreviewZoom = { scale: 1, x: 0, y: 0 };
/** A drag pans only from here up; below it the picture is effectively at fit. */
const PAN_FROM = 1.05;
const STEP_ZOOM = 2.5;
const SWIPE_PX = 56;

/** The default surface of the media tab: an image you can zoom and pan, or a clip that carries on where it was. */
export function MediaViewer({ item, full, onNavigate, controller }: MediaSurfaceProps) {
  return item.kind === "image"
    ? <ImageStage key={item.image.src} src={item.image.src} name={item.image.name} full={full} onNavigate={onNavigate} />
    : <VideoStage key={mediaKey(item)} item={item} active={controller.active} mountVideo={controller.mountVideo} />;
}

/** True when the browser already holds this picture, so it can be drawn in the first frame instead of fading in. */
function cached(src: string): boolean {
  if (typeof Image !== "function") return false;
  const probe = new Image();
  probe.src = src;
  return probe.complete && probe.naturalWidth > 0;
}

/** Keeps a zoomed picture covering the stage (or centred where it is smaller), so it can never be dragged away. */
export function clampZoom(zoom: PreviewZoom, img: HTMLElement | null, stage: HTMLElement | null): PreviewZoom {
  if (zoom.scale <= 1 || !img || !stage) return FITTED;
  const axis = (position: number, size: number, room: number, offset: number) => (size <= room
    ? (room - size) / 2 - offset
    : Math.min(-offset, Math.max(room - offset - size, position))) || 0;
  return {
    scale: zoom.scale,
    x: axis(zoom.x, img.offsetWidth * zoom.scale, stage.clientWidth, img.offsetLeft),
    y: axis(zoom.y, img.offsetHeight * zoom.scale, stage.clientHeight, img.offsetTop),
  };
}

type Gesture =
  | { kind: "pan"; id: number; x: number; y: number; from: PreviewZoom }
  | { kind: "pinch"; distance: number; mid: { x: number; y: number }; from: PreviewZoom }
  | { kind: "swipe"; id: number; x: number; y: number };

/** Zoom keeps the point under the pointer (or between two fingers) still; drag pans once zoomed, held inside the stage;
 * double click or Z toggles a close look; a sideways swipe at fit steps through the message's pictures. */
export function ImageStage({ src, name, full, onNavigate }: { src: string; name: string; full: boolean; onNavigate?: (step: -1 | 1) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const [zoom, setZoomRaw] = useState(FITTED);
  // A picture the chat already showed paints in the first frame; only a new one fades in.
  const [state, setState] = useState<"loading" | "ready" | "failed">(() => cached(src) ? "ready" : "loading");
  const fades = useRef(state === "loading");
  const [attempt, setAttempt] = useState(0);
  const [moving, setMoving] = useState(false);
  const [swipe, setSwipe] = useState(0);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  // A pointer that moved (a pan, a pinch, a swipe) ends in a click the stage keeps: it never leaves full view.
  const moved = useRef(false);
  const gesture = useRef<Gesture | null>(null);
  const setZoom = useCallback((next: PreviewZoom | ((current: PreviewZoom) => PreviewZoom)) => {
    setZoomRaw((current) => clampZoom(typeof next === "function" ? next(current) : next, picture.current, stage.current));
  }, []);
  // A new stage size (beside <-> full) refits: the old offsets were for the old box.
  useLayoutEffect(() => setZoomRaw(FITTED), [full]);
  // The pane dragged wider or narrower, or the window resized: the picture stays held inside the stage.
  useEffect(() => {
    const area = stage.current;
    if (!area || typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(() => setZoom((current) => current));
    watch.observe(area);
    return () => watch.disconnect();
  }, [setZoom]);
  useLayoutEffect(() => {
    const img = picture.current;
    if (img?.complete && img.naturalWidth > 0) setState("ready");
  }, [src, attempt]);

  const pointIn = useCallback((clientX: number, clientY: number) => {
    const area = stage.current!.getBoundingClientRect();
    const img = picture.current!;
    return { x: clientX - area.left - img.offsetLeft, y: clientY - area.top - img.offsetTop };
  }, []);

  useEffect(() => {
    const area = stage.current;
    if (!area) return;
    // React's wheel listener is passive; this one must stop the page (and trackpad pinch) zooming instead.
    const onWheel = (event: WheelEvent) => {
      if (!picture.current) return;
      event.preventDefault();
      const deltaY = wheelPixels(event, area.clientHeight);
      if (deltaY === 0) return;
      setZoom((current) => zoomAtPoint(current, deltaY, pointIn(event.clientX, event.clientY)));
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    return () => area.removeEventListener("wheel", onWheel);
  }, [pointIn, setZoom]);

  const scaleAround = (from: PreviewZoom, scale: number, at: { x: number; y: number }, to = at): PreviewZoom => {
    const next = Math.min(PREVIEW_ZOOM_MAX, Math.max(1, scale));
    if (next === 1) return FITTED;
    const ratio = next / from.scale;
    return { scale: next, x: to.x - (at.x - from.x) * ratio, y: to.y - (at.y - from.y) * ratio };
  };
  const zoomTo = (scale: number, point?: { x: number; y: number }) => {
    const img = picture.current;
    if (!img) return;
    const at = point ?? { x: img.offsetWidth / 2, y: img.offsetHeight / 2 };
    setZoom((current) => scaleAround(current, scale, at));
  };

  const pinchOf = () => {
    const [a, b] = [...pointers.current.values()];
    return { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (!picture.current) return;
    // A touch pointer is already held by what it landed on, and a synthetic one cannot be captured: either way, carry on.
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* not capturable */ }
    if (pointers.current.size === 0) moved.current = false;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 2) {
      const { distance, mid } = pinchOf();
      gesture.current = { kind: "pinch", distance, mid: pointIn(mid.x, mid.y), from: zoom };
      setSwipe(0);
      setMoving(true);
    } else if (pointers.current.size === 1) {
      if (zoom.scale >= PAN_FROM) { gesture.current = { kind: "pan", id: event.pointerId, x: event.clientX, y: event.clientY, from: zoom }; setMoving(true); }
      else if (event.pointerType !== "mouse" && onNavigate) gesture.current = { kind: "swipe", id: event.pointerId, x: event.clientX, y: event.clientY };
    }
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const was = pointers.current.get(event.pointerId);
    if (!was) return;
    if (Math.abs(event.clientX - was.x) + Math.abs(event.clientY - was.y) > 3) moved.current = true;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const now = gesture.current;
    if (!now) return;
    if (now.kind === "pinch" && pointers.current.size >= 2) {
      const { distance, mid } = pinchOf();
      setZoom(scaleAround(now.from, now.from.scale * distance / now.distance, now.mid, pointIn(mid.x, mid.y)));
    } else if (now.kind === "pan" && now.id === event.pointerId) {
      setZoom({ ...now.from, x: now.from.x + event.clientX - now.x, y: now.from.y + event.clientY - now.y });
    } else if (now.kind === "swipe" && now.id === event.pointerId) {
      setSwipe(event.clientX - now.x);
    }
  };
  const endPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const now = gesture.current;
    const at = pointers.current.get(event.pointerId);
    pointers.current.delete(event.pointerId);
    if (now?.kind === "swipe" && now.id === event.pointerId) {
      setSwipe(0);
      gesture.current = null;
      // A cancelled touch (the page took it to scroll) is not a swipe.
      if (event.type === "pointercancel" || !at) return;
      const dx = at.x - now.x, dy = at.y - now.y;
      // In a right-to-left page the next picture comes from the left.
      const rtl = stage.current ? getComputedStyle(stage.current).direction === "rtl" : false;
      if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) onNavigate?.((dx < 0) !== rtl ? 1 : -1);
      return;
    }
    if (now?.kind === "pinch" && pointers.current.size === 1) {
      // One finger stays down: it carries on panning from here.
      const [[id, point]] = [...pointers.current.entries()];
      setZoomRaw((current) => {
        // Barely zoomed snaps back to fit rather than arming a pan that would jump under the finger left down.
        gesture.current = current.scale >= PAN_FROM ? { kind: "pan", id, x: point.x, y: point.y, from: current } : null;
        return current.scale < PAN_FROM ? FITTED : current;
      });
      return;
    }
    if (pointers.current.size === 0) { gesture.current = null; setMoving(false); }
  };

  const style: CSSProperties | undefined = zoom.scale === 1
    ? (swipe ? { transform: `translateX(${swipe}px)` } : undefined)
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
      onClick={(event) => { if (moved.current || zoom.scale > 1) event.stopPropagation(); moved.current = false; }}
      onDoubleClick={(event) => zoomTo(zoom.scale > 1 ? 1 : STEP_ZOOM, pointIn(event.clientX, event.clientY))}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
      className={cn(
        "relative flex size-full min-h-0 select-none items-center justify-center overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60",
        // At fit the page keeps its own vertical scroll; sideways swipes and two-finger zoom are the picture's. Zoomed, every
        // drag pans the picture. (Native pinch is not given back: it would zoom the whole app, not the picture.)
        zoom.scale > 1 ? "touch-none cursor-grab active:cursor-grabbing" : "touch-pan-y cursor-zoom-in",
      )}
    >
      {state === "loading" && (
        <div role="status" className={cn("absolute inset-0 flex items-center justify-center gap-2 text-[13px]", full ? "text-white/75" : "text-ink-secondary")}>
          <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" /> {t("attach.imageLoading")}
        </div>
      )}
      {state === "failed" ? (
        <div role="alert" className={cn("flex flex-col items-center gap-3", full ? "text-white/80" : "text-ink-secondary")}>
          <ImageOff size={30} />
          <span className="text-[13px]">{t("attach.imageFailed")}</span>
          <button type="button" className="ui-button inline-flex items-center gap-1.5 text-[12px]" onClick={() => { fades.current = true; setState("loading"); setAttempt((n) => n + 1); }}>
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
          decoding={state === "ready" ? "sync" : "async"}
          fetchPriority="high"
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
          style={style}
          className={cn(
            "block max-h-full max-w-full object-contain",
            fades.current && "transition-opacity duration-150 motion-reduce:transition-none",
            state === "ready" ? "opacity-100" : "opacity-0",
            // Only while a gesture runs: a resting picture stays crisp at every zoom.
            moving && "will-change-transform",
            !moving && swipe === 0 && zoom.scale === 1 && "transition-transform duration-200 motion-reduce:transition-none",
          )}
        />
      )}
      {zoom.scale > 1 && (
        <button type="button" aria-live="polite" aria-label={t("media.zoomReset", { zoom: Math.round(zoom.scale * 100) })} title={`${t("media.zoomReset", { zoom: Math.round(zoom.scale * 100) })} (0)`}
          onPointerDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} onClick={() => setZoom(FITTED)}
          className="absolute bottom-3 start-3 rounded-full bg-black/55 px-2 py-0.5 text-[11px] tabular-nums text-white hover:bg-black/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70">
          {Math.round(zoom.scale * 100)}%
        </button>
      )}
    </div>
  );
}

/** The clip's one <video> (media-element.ts) moved into this stage: a clip playing in the chat keeps playing here from
 * the same frame, with no second download. Until it is in, the frame it left on (or the poster) shows. The slot stays
 * mounted under every message (loading, error, playing in the chat), so Retry and Show here always have a place. */
function VideoStage({ item, active, mountVideo }: {
  item: Extract<MediaSurfaceProps["item"], { kind: "video" }>;
  active: boolean;
  mountVideo: (container: HTMLElement) => () => void;
}) {
  const key = mediaKey(item);
  const entry = useVideoEntry(key);
  const slot = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!active || !slot.current) return;
    ensureVideo(key, item.file, item.message, loadMessageVideo);
    return mountVideo(slot.current);
  }, [key, item.file, item.message, active, mountVideo]);

  const still = lastStill(key) ?? item.poster;
  const here = Boolean(entry && slot.current && shownIn(entry) === slot.current);
  const failed = entry?.status === "error";
  const overlay = "absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 p-4 text-center text-white/85";
  return (
    <div data-media-stage="video" className="relative flex size-full min-h-0 items-center justify-center overflow-hidden bg-black">
      {still && <img src={still} alt="" aria-hidden="true" draggable={false} className="pointer-events-none absolute inset-0 m-auto max-h-full max-w-full object-contain" />}
      {!failed && entry?.status !== "ready" && !still && (
        <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 text-[13px] text-white/75">
          <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" /> {t("attach.videoLoading")}
        </div>
      )}
      <div ref={slot} className="relative flex size-full min-h-0 items-center justify-center" />
      {failed ? (
        <div role="alert" className={cn(overlay, "bg-black")}>
          <Film size={28} />
          <span className="text-[13px]">{entry.error}</span>
          {entry.undecodable && entry.source ? (
            <a href={entry.source} download={item.file.name} className="ui-button inline-flex items-center gap-1.5 text-[12px]">{t("attach.download")}</a>
          ) : !entry.tooLarge && (
            <button type="button" className="ui-button inline-flex items-center gap-1.5 text-[12px]" onClick={() => ensureVideo(key, item.file, item.message, loadMessageVideo)}>
              <RotateCcw size={13} /> {t("chat.retry")}
            </button>
          )}
        </div>
      ) : entry && !here ? (
        <div className={cn(overlay, "bg-black/55")}>
          <span className="text-[13px]">{t("media.playingInChat")}</span>
          <button type="button" className="ui-button inline-flex items-center gap-1.5 text-[12px]" onClick={() => claimVideo(key, "viewer")}>
            <Play size={13} fill="currentColor" aria-hidden="true" /> {t("media.showHere")}
          </button>
        </div>
      ) : entry?.blocked && (
        <button type="button" onClick={() => playNow(key)} aria-label={t("media.playAria", { name: item.file.name })}
          className="absolute inset-0 z-10 m-auto flex size-16 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
          <Play size={26} fill="currentColor" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
