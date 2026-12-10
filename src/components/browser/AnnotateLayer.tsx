// Pointing at the bot's browser page: pick an element, mark an area, or draw, and each goes to the composer as a chip
// with its picture, drawn over the streamed frame of the remote browser, which is asked what is under a point over the
// view's own socket, and cropped from that frame.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowDownUp, Check, Crosshair, PenLine, Square, SquareDashed, Trash2, Undo2, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { addStrokePoint, startStroke, strokePath, type AnnotationPoint, type StrokeGeometry } from "@/lib/annotation-stroke";
import { POINT_LIMITS } from "../../../shared/app-frame/point";
import type { BrowserPick, BrowserPickRect, PagePick } from "../../../shared/browser-pick";
import { letterbox } from "./StreamSurface";
import type { GivePickOutcome } from "./annotation-target";

/** Points are fractions of the frame, so the marks stay on the page when the panel is resized. */
export type AnnotationMark = { kind: "pen"; stroke: StrokeGeometry } | { kind: "box"; from: AnnotationPoint; to: AnnotationPoint };

export const ANNOTATION_COLOR = "#ef4444";
/** Marks one picture carries; past it a new mark is refused, so earlier ones are never dropped. */
export const ANNOTATION_MARK_LIMIT = 50;
const STROKE_POINT_LIMIT = 2_000;
const WIDTH = 0.004;
/** Page CSS px kept around a picked element's crop. */
const CROP_PADDING = 8;
/** A press that moves less than this (client px) is a click. */
const CLICK_SLOP = 4;
const TINY = 0.005;

export type AnnotateTool = "element" | "area" | "pen" | "box";
type Fraction = { x: number; y: number; width: number; height: number };
type Hover = { rect: Fraction; tag: string };
type SelectedElement = { pick: BrowserPick; outline: Hover | null; picture: Promise<Blob | null> | null };
/** What the panel asks the page: null when this view cannot ask it (the older live view). */
export type AskPage = (x: number, y: number, element: boolean) => Promise<PagePick | null>;

const tool = "flex size-8 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-inset hover:text-ink aria-pressed:bg-accent/15 aria-pressed:text-accent-text disabled:opacity-40";

function scaled(mark: AnnotationMark, width: number, height: number): AnnotationMark {
  const at = (point: AnnotationPoint) => ({ x: point.x * width, y: point.y * height });
  if (mark.kind === "box") return { kind: "box", from: at(mark.from), to: at(mark.to) };
  const [first, ...rest] = mark.stroke.points.map(at);
  const stroke = startStroke(first!);
  for (const point of rest) addStrokePoint(stroke, point);
  return { kind: "pen", stroke };
}

function boxRect(from: AnnotationPoint, to: AnnotationPoint) {
  return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
}

/** Longest side of each picture, in px: a picture costs a model far more than words, so each is only as large as
 * reading it needs. */
export const PICTURE_MAX = { element: 480, area: 800, drawing: 1280 } as const;

/** A canvas made only to encode a picture of `width`×`height` frame px, shrunk to fit `maxSide`: its pixels are let go
 * as soon as the PNG exists, not when GC finds it. */
async function encode(width: number, height: number, maxSide: number, paint: (context: CanvasRenderingContext2D) => void): Promise<Blob | null> {
  const out = document.createElement("canvas");
  const scale = Math.min(1, maxSide / Math.max(width, height));
  out.width = Math.max(1, Math.round(width * scale));
  out.height = Math.max(1, Math.round(height * scale));
  try {
    const context = out.getContext("2d");
    if (!context) return null;
    context.scale(scale, scale);
    paint(context);
    return await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
  } finally {
    out.width = 0;
    out.height = 0;
  }
}

/** The frame with every mark drawn on it, as a PNG. */
export function flattenAnnotations(frame: HTMLCanvasElement, marks: readonly AnnotationMark[]): Promise<Blob | null> {
  return encode(frame.width, frame.height, PICTURE_MAX.drawing, (context) => {
    context.drawImage(frame, 0, 0);
    context.strokeStyle = ANNOTATION_COLOR;
    context.lineWidth = Math.max(2, WIDTH * Math.max(frame.width, frame.height));
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const mark of marks.map((each) => scaled(each, frame.width, frame.height))) {
      if (mark.kind === "pen") context.stroke(new Path2D(strokePath(mark.stroke)));
      else {
        const rect = boxRect(mark.from, mark.to);
        context.strokeRect(rect.x, rect.y, rect.width, rect.height);
      }
    }
  });
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** The part of the frame a fraction of it covers, as a PNG; null when it covers nothing. */
export function cropFrame(frame: HTMLCanvasElement, part: Fraction, maxSide: number): Promise<Blob | null> {
  const left = clamp01(part.x) * frame.width;
  const top = clamp01(part.y) * frame.height;
  const width = Math.min(frame.width - left, part.width * frame.width);
  const height = Math.min(frame.height - top, part.height * frame.height);
  if (!(width >= 1 && height >= 1)) return Promise.resolve(null);
  return encode(width, height, maxSide, (context) => context.drawImage(frame, left, top, width, height, 0, 0, width, height));
}

/** A rectangle in page CSS px as a fraction of the view it was measured in. */
export function fractionOf(rect: BrowserPickRect, view: { width: number; height: number }, padding = 0): Fraction | null {
  if (!(view.width > 0 && view.height > 0)) return null;
  const x = Math.max(0, rect.x - padding);
  const y = Math.max(0, rect.y - padding);
  const right = Math.min(view.width, rect.x + rect.width + padding);
  const bottom = Math.min(view.height, rect.y + rect.height + padding);
  if (right <= x || bottom <= y) return null;
  return { x: x / view.width, y: y / view.height, width: (right - x) / view.width, height: (bottom - y) / view.height };
}

const PAGE_KEY_EVENTS = ["keydown", "keyup", "keypress", "beforeinput", "input", "paste", "compositionstart", "compositionupdate", "compositionend"] as const;

/** While the layer is up, the page beneath it (the stream's hidden input, which types into the bot's browser) gets no
 * keys: its focus moves to the layer, and any key event aimed beside the layer in the page area is stopped before the
 * page's own handlers. Returns the undo. */
export function keepKeysOffPage(layer: HTMLElement | null): () => void {
  const page = layer?.parentElement;
  if (!layer || !page) return () => {};
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && page.contains(focused) && !layer.contains(focused)) focused.blur();
  layer.focus({ preventScroll: true });
  const stop = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Node) || !page.contains(target) || layer.contains(target)) return;
    if (event.type === "keydown" && (event as KeyboardEvent).key === "Escape") return;
    event.preventDefault();
    event.stopPropagation();
  };
  for (const type of PAGE_KEY_EVENTS) window.addEventListener(type, stop, true);
  return () => {
    for (const type of PAGE_KEY_EVENTS) window.removeEventListener(type, stop, true);
  };
}

export function AnnotateLayer({ frame, viewport, ask, page, onPick, onClose }: {
  /** The stream's canvas once it shows a page; null on a remote desktop or native pane, which have no frame to mark. */
  frame: () => HTMLCanvasElement | null;
  /** The page's size in CSS px, which the frame shows. */
  viewport: () => { width: number; height: number } | null;
  /** Null when the page cannot be asked: no element tool, and an area names the page the panel last showed. */
  ask: AskPage | null;
  /** The page the panel shows, for an area or drawing the page could not be asked about. */
  page: { url: string; title: string };
  /** A pick and its picture for the composer, and whether the composer took them. */
  onPick: (pick: BrowserPick, picture: Blob | null) => Promise<GivePickOutcome>;
  onClose: () => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<AnnotateTool>(ask ? "element" : "area");
  const [marks, setMarks] = useState<AnnotationMark[]>([]);
  const [drawing, setDrawing] = useState<AnnotationMark | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [selected, setSelected] = useState<SelectedElement | null>(null);
  const [note, setNote] = useState("");
  const [attaching, setAttaching] = useState(false);
  const [notice, setNotice] = useState("");
  const [edge, setEdge] = useState<"top" | "bottom">("top");
  const [, redraw] = useState(0);
  const press = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  /** Counts element asks, so the answer to an earlier click, or one made before a tool change, never becomes the selection. */
  const selectionRequest = useRef(0);
  /** `left` counts the times the pointer left the layer, so an answer asked before it left is not shown. */
  const hovering = useRef<{ busy: boolean; next: AnnotationPoint | null; left: number }>({ busy: false, next: null, left: 0 });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.type !== "keydown" || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    const stopPage = keepKeysOffPage(root.current);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      stopPage();
    };
  }, [onClose]);
  const canvas = frame();
  const area = layer.current?.getBoundingClientRect();
  const shown = canvas && area && canvas.width > 0 && canvas.height > 0 ? letterbox(area, canvas) : null;

  /** Where on the frame a pointer is. A drag's end past the frame is held to its edge; with `inside`, a point off the
   * frame (in the bars beside a letterboxed page) is null, so nothing at the page's edge is picked by mistake. */
  const pointAt = (event: { clientX: number; clientY: number }, inside = false): AnnotationPoint | null => {
    const box = layer.current?.getBoundingClientRect();
    const current = frame();
    if (!box || !current || current.width < 1) return null;
    const placed = letterbox(box, current);
    const x = (event.clientX - box.left - placed.left) / placed.width;
    const y = (event.clientY - box.top - placed.top) / placed.height;
    if (inside && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    return { x: clamp01(x), y: clamp01(y) };
  };
  const cssAt = (point: AnnotationPoint) => {
    const view = viewport();
    return view ? { x: point.x * view.width, y: point.y * view.height } : null;
  };
  const fallbackView = () => viewport() ?? { width: 0, height: 0 };

  const hoverNext = () => {
    const state = hovering.current;
    const point = state.next;
    if (!ask || state.busy || !point) return;
    const css = cssAt(point);
    state.next = null;
    if (!css) return;
    state.busy = true;
    const left = state.left;
    void ask(css.x, css.y, true).then((answer) => {
      state.busy = false;
      if (!alive.current) return;
      if (left !== state.left) return hoverNext();
      const element = answer?.element;
      const rect = element ? fractionOf(element.rect, answer.viewport) : null;
      setHover(element && rect ? { rect, tag: element.tag } : null);
      hoverNext();
    });
  };

  /** An element can go without its picture; an area or a drawing is its picture, so it waits for another try. */
  const give = async (pick: BrowserPick, picture: Promise<Blob | null> | null) => {
    const made = picture ? await picture : null;
    if (!alive.current) return false;
    if (picture && !made && pick.what !== "element") {
      setNotice(t("browser.annotate.failed"));
      return false;
    }
    const outcome = await onPick(pick, made);
    if (!alive.current) return false;
    if (outcome !== "given") {
      setNotice(t(outcome === "full" ? "browser.annotate.noRoom" : "browser.annotate.noComposer"));
      return false;
    }
    setNotice(picture && !made ? t("browser.annotate.failed") : "");
    return true;
  };

  const pickElement = async (point: AnnotationPoint) => {
    const request = ++selectionRequest.current;
    setSelected(null);
    setNote("");
    const css = cssAt(point);
    const answer = css && ask ? await ask(css.x, css.y, true) : null;
    const element = answer?.element;
    if (!alive.current || request !== selectionRequest.current) return;
    if (!answer || !element) return setNotice(t("browser.point.nothingThere"));
    const current = frame();
    const crop = fractionOf(element.rect, answer.viewport, CROP_PADDING);
    const outline = fractionOf(element.rect, answer.viewport);
    const { rect, ...words } = element;
    setNotice("");
    setSelected({
      pick: { kind: "browser", what: "element", pageUrl: answer.pageUrl, title: answer.title, viewport: answer.viewport, scroll: answer.scroll, rect, element: words },
      outline: outline ? { rect: outline, tag: element.tag } : null,
      picture: current && crop ? cropFrame(current, crop, PICTURE_MAX.element) : null,
    });
  };

  const attachElement = async () => {
    if (!selected || attaching) return;
    setAttaching(true);
    const text = note.trim();
    try {
      if (await give({ ...selected.pick, ...(text ? { note: text } : {}) }, selected.picture)) {
        setSelected(null);
        setNote("");
      }
    } finally {
      if (alive.current) setAttaching(false);
    }
  };

  const markArea = async (from: AnnotationPoint, to: AnnotationPoint) => {
    const part = boxRect(from, to);
    const center = cssAt({ x: part.x + part.width / 2, y: part.y + part.height / 2 });
    const answer = ask && center ? await ask(center.x, center.y, false) : null;
    if (!alive.current) return;
    const view = answer?.viewport.width ? answer.viewport : fallbackView();
    const rect = { x: part.x * view.width, y: part.y * view.height, width: part.width * view.width, height: part.height * view.height };
    const current = frame();
    await give({ kind: "browser", what: "area", pageUrl: answer?.pageUrl ?? page.url, title: answer?.title ?? page.title, viewport: view, ...(answer ? { scroll: answer.scroll } : {}), rect },
      current ? cropFrame(current, part, PICTURE_MAX.area) : null);
  };

  const ownsGesture = (event: ReactPointerEvent<HTMLDivElement>) => press.current?.pointerId === event.pointerId;
  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || press.current || attaching) return;
    const point = pointAt(event);
    if (!point) return setNotice(t("browser.annotate.noFrame"));
    event.currentTarget.setPointerCapture(event.pointerId);
    press.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    if (mode === "element") return;
    if ((mode === "pen" || mode === "box") && marks.length >= ANNOTATION_MARK_LIMIT) return setNotice(t("browser.annotate.tooMany", { count: ANNOTATION_MARK_LIMIT }));
    setNotice("");
    setDrawing(mode === "pen" ? { kind: "pen", stroke: startStroke(point) } : { kind: "box", from: point, to: point });
  };
  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (mode === "element") {
      if (event.buttons !== 0) return;
      hovering.current.next = pointAt(event, true);
      if (!hovering.current.next) setHover(null);
      hoverNext();
      return;
    }
    if (!drawing || !ownsGesture(event)) return;
    const point = pointAt(event);
    if (!point) return;
    if (drawing.kind === "box") setDrawing({ ...drawing, to: point });
    else if (drawing.stroke.points.length < STROKE_POINT_LIMIT) {
      addStrokePoint(drawing.stroke, point);
      redraw((n) => n + 1);
    }
  };
  const onUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!ownsGesture(event)) return;
    const start = press.current;
    press.current = null;
    if (mode === "element") {
      const point = pointAt(event, true);
      if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= CLICK_SLOP) return;
      if (point) void pickElement(point);
      else setNotice(t("browser.point.nothingThere"));
      return;
    }
    if (!drawing) return;
    setDrawing(null);
    const tiny = drawing.kind === "box" && (Math.abs(drawing.to.x - drawing.from.x) < TINY || Math.abs(drawing.to.y - drawing.from.y) < TINY);
    if (tiny) return;
    if (mode === "area" && drawing.kind === "box") void markArea(drawing.from, drawing.to);
    else setMarks([...marks, drawing]);
  };
  const attachDrawing = async () => {
    const current = frame();
    if (!current || current.width < 1) return setNotice(t("browser.annotate.noFrame"));
    const view = fallbackView();
    const drawn = marks;
    if (await give({ kind: "browser", what: "drawing", pageUrl: page.url, title: page.title, viewport: view }, flattenAnnotations(current, drawn))) {
      setMarks((now) => now.filter((mark) => !drawn.includes(mark)));
    }
  };

  const all = drawing ? [...marks, drawing] : marks;
  const busy = Boolean(drawing);
  const marker = selected?.outline ?? hover;
  const changeMode = (next: AnnotateTool) => {
    if (next === mode || attaching) return;
    selectionRequest.current++;
    setMode(next);
    setHover(null);
    setSelected(null);
    setNote("");
  };
  const toolButton = (name: AnnotateTool, label: string, Icon: typeof PenLine) => (
    <button type="button" className={tool} aria-pressed={mode === name} aria-label={label} title={label} onClick={() => changeMode(name)}><Icon size={16} /></button>
  );
  const strokeWidth = shown ? Math.max(2, WIDTH * Math.max(shown.width, shown.height)) : 2;
  return (
    <div ref={root} tabIndex={-1} className="absolute inset-0 z-30 outline-none" data-browser-annotate>
      <div ref={layer} className="absolute inset-0 cursor-crosshair touch-none" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={(event) => { if (!ownsGesture(event)) return; press.current = null; setDrawing(null); }}
        onLostPointerCapture={(event) => { if (!ownsGesture(event)) return; press.current = null; setDrawing(null); }}
        onPointerLeave={() => { if (mode !== "element") return; hovering.current.next = null; hovering.current.left += 1; setHover(null); }}>
        {shown ? (
          <svg className="pointer-events-none absolute" style={{ left: shown.left, top: shown.top, width: shown.width, height: shown.height }}
            viewBox={`0 0 ${shown.width} ${shown.height}`} aria-hidden="true">
            {marker && mode === "element" ? (
              <g data-pick-hover={marker.tag}>
                <rect x={marker.rect.x * shown.width} y={marker.rect.y * shown.height} width={marker.rect.width * shown.width} height={marker.rect.height * shown.height}
                  fill="color-mix(in srgb, var(--color-accent) 12%, transparent)" stroke="var(--color-accent)" strokeWidth={2} rx={3} />
                <text x={Math.max(4, marker.rect.x * shown.width)} y={Math.max(14, marker.rect.y * shown.height - 6)} fill="var(--color-accent)" fontSize={12} fontWeight={600}>{`<${marker.tag}>`}</text>
              </g>
            ) : null}
            {all.map((mark, index) => {
              const each = scaled(mark, shown.width, shown.height);
              const area = mode === "area" && mark === drawing;
              if (each.kind === "pen") return <path key={index} d={strokePath(each.stroke)} fill="none" stroke={ANNOTATION_COLOR} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />;
              const rect = boxRect(each.from, each.to);
              return area
                ? <rect key={index} {...rect} fill="color-mix(in srgb, var(--color-accent) 12%, transparent)" stroke="var(--color-accent)" strokeWidth={2} strokeDasharray="6 4" />
                : <rect key={index} {...rect} fill="none" stroke={ANNOTATION_COLOR} strokeWidth={strokeWidth} />;
            })}
          </svg>
        ) : null}
      </div>
      <div role="toolbar" aria-label={t("browser.annotate.toolbar")} data-edge={edge}
        className={`absolute start-1/2 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-0.5 rounded-xl border border-hairline/50 bg-card p-1 shadow-lg transition-opacity rtl:translate-x-1/2 ${edge === "top" ? "top-2" : "bottom-2"} ${busy ? "pointer-events-none opacity-30" : ""}`}>
        {ask ? toolButton("element", t("browser.point.element"), Crosshair) : null}
        {toolButton("area", t("browser.point.areaTool"), SquareDashed)}
        <span className="mx-0.5 h-5 w-px shrink-0 bg-hairline/60" aria-hidden="true" />
        {toolButton("pen", t("browser.annotate.pen"), PenLine)}
        {toolButton("box", t("browser.annotate.box"), Square)}
        <button type="button" className={tool} disabled={!marks.length} aria-label={t("browser.annotate.undo")} title={t("browser.annotate.undo")} onClick={() => setMarks(marks.slice(0, -1))}><Undo2 size={16} /></button>
        <button type="button" className={tool} disabled={!marks.length} aria-label={t("browser.annotate.clear")} title={t("browser.annotate.clear")} onClick={() => setMarks([])}><Trash2 size={16} /></button>
        <button type="button" disabled={!marks.length} onClick={() => void attachDrawing()} className="flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-2.5 text-[12px] text-accent-ink disabled:opacity-40"><Check size={14} />{t("browser.annotate.attach")}</button>
        <span className="mx-0.5 h-5 w-px shrink-0 bg-hairline/60" aria-hidden="true" />
        <button type="button" className={tool} aria-label={t("browser.point.moveToolbar")} title={t("browser.point.moveToolbar")} onClick={() => setEdge(edge === "top" ? "bottom" : "top")}><ArrowDownUp size={16} /></button>
        <button type="button" className={tool} aria-label={t("browser.annotate.close")} title={t("browser.annotate.close")} onClick={onClose}><X size={16} /></button>
      </div>
      {selected ? (
        <form data-browser-annotation-attachment
          className={`absolute inset-x-2 mx-auto flex max-w-sm gap-2 rounded-xl border border-hairline/50 bg-card p-1.5 shadow-lg ${edge === "top" ? "bottom-2" : "top-2"}`}
          onSubmit={(event) => { event.preventDefault(); void attachElement(); }}>
          <input aria-label={t("browser.annotate.describe")} placeholder={t("browser.annotate.describe")}
            value={note} onChange={(event) => setNote(event.currentTarget.value)} maxLength={POINT_LIMITS.note}
            className="min-w-0 flex-1 rounded-md bg-inset px-2 py-1.5 text-[13px] focus:outline-accent" />
          <button type="submit" disabled={attaching}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-2.5 text-[12px] text-accent-ink disabled:opacity-40">
            <Check size={14} aria-hidden="true" />{t("browser.annotate.attachSelection")}
          </button>
        </form>
      ) : null}
      {notice ? <p role="alert" className={`absolute start-1/2 max-w-[calc(100%-1rem)] -translate-x-1/2 rounded-lg bg-card px-3 py-1.5 text-[12px] text-danger shadow rtl:translate-x-1/2 ${edge === "top" ? "top-14" : "bottom-14"}`}>{notice}</p> : null}
    </div>
  );
}
