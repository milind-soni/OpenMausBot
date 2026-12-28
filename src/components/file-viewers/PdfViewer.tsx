import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown, ChevronUp, LoaderCircle, Minus, Plus, Printer, Search, X } from "lucide-react";
import { flushSync } from "react-dom";
import { GlobalWorkerOptions, getDocument, TextLayer, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { BundledCMapReader, BundledStandardFonts } from "@/lib/pdf-assets";
import { findInPage, fitToWidth, foldCase, pageAt, pageLinks, pagesInView, pageTops, usablePageSize, type PdfMatch } from "@/lib/pdf-view";
import { previewHeight } from "../HtmlFilePreview";
import "./pdf-viewer.css";

GlobalWorkerOptions.workerSrc = workerUrl;

/** What the person has selected in the PDF, and the page it starts on (1-based). */
export interface PdfSelection {
  text: string;
  page: number;
}

type Match = PdfMatch;
interface PageSize { width: number; height: number }
interface PageSizes { widths: Float64Array; heights: Float64Array }

const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
// Pages this many pixels outside the view are drawn ahead of the scroll; pages further away give their canvas back.
const NEAR_MARGIN = 800;
// A scroll faster than a view in this time races past pages nobody sees, so drawing waits until it slows down.
const RACE_VIEW_MS = 100;
// A move after a longer rest is a jump to a page, not a race.
const REST_MS = 150;
const PAGE_GAP = 12;
const PAGE_PADDING = 12;
const MAX_MATCHES = 1000;

interface ViewerProps { data: Blob; fill?: boolean; onSelectionChange?: (selection: PdfSelection | null) => void }

/** A PDF drawn with pdf.js, or `fallback` once that cannot show or print it. */
export default function PdfViewer({ fallback, ...viewer }: ViewerProps & { fallback?: ReactNode }) {
  const [failed, setFailed] = useState(false);
  const giveUp = useCallback(() => setFailed(true), []);
  if (!failed) return <DrawnPdf {...viewer} onFailed={giveUp} />;
  return fallback || <p role="alert" className="p-8 text-center text-sm text-ink-secondary">{t("pdf.loadFailed")}</p>;
}

/** Only pages near the view hold a canvas, text stays selectable, and links open outside. */
function DrawnPdf({ data, fill = false, onSelectionChange, onFailed }: ViewerProps & { onFailed: () => void }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<PageSizes | null>(null);
  const [zoom, setZoom] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);
  const [nearPages, setNearPages] = useState<[number, number]>([1, 2]);
  const [racing, setRacing] = useState(false);
  const [pageInput, setPageInput] = useState("1");
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  const [searching, setSearching] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const pageTexts = useRef(new Map<number, Promise<string>>());
  const learnedSizes = useRef(new Map<number, PageSize>());
  const flushFrame = useRef(0);
  const scrollAnchor = useRef<{ page: number; within: number } | null>(null);
  const topsNow = useRef<Float64Array | null>(null);
  const sizesNow = useRef<PageSizes | null>(null);

  useEffect(() => {
    let cancelled = false;
    let loading: PDFDocumentLoadingTask | null = null;
    void (async () => {
      try {
        const bytes = new Uint8Array(await data.arrayBuffer());
        if (cancelled) return;
        // Security: pdf.js never compiles code from the file, and no scripting sandbox is loaded, so the PDF's own scripts never run.
        loading = getDocument({ data: bytes, isEvalSupported: false, enableXfa: false, CMapReaderFactory: BundledCMapReader, StandardFontDataFactory: BundledStandardFonts });
        const loaded = await loading.promise;
        const first = await loaded.getPage(1);
        const viewport = first.getViewport({ scale: 1 });
        if (cancelled) return;
        const size = usablePageSize(viewport.width, viewport.height);
        setSizes({ widths: new Float64Array(loaded.numPages).fill(size.width), heights: new Float64Array(loaded.numPages).fill(size.height) });
        setPdf(loaded);
      } catch {
        if (!cancelled) onFailed();
      }
    })();
    return () => {
      cancelled = true;
      pageTexts.current.clear();
      learnedSizes.current.clear();
      cancelAnimationFrame(flushFrame.current);
      flushFrame.current = 0;
      void loading?.destroy();
    };
  }, [data, onFailed]);

  const { print, printFrame } = usePrint(data, onFailed);

  const width = useRoomWidth(scroller, pdf !== null && sizes !== null);

  const fitScale = sizes ? fitToWidth(width, sizes.widths[0]!) : 1;
  const scale = fitScale * zoom;

  const pageText = useCallback((page: number) => {
    let text = pageTexts.current.get(page);
    if (!text && pdf) {
      text = pdf.getPage(page).then((p) => p.getTextContent()).then((content) => content.items.map((item) => ("str" in item ? item.str : "")).join(""));
      pageTexts.current.set(page, text);
      text.catch(() => pageTexts.current.delete(page));
    }
    return text ?? Promise.resolve("");
  }, [pdf]);

  // Pages are laid out at the first page's size, so a PDF with thousands of pages opens as fast as a short one, and
  // each takes its own size once known, so pages of mixed sizes never overlap.
  const tops = useMemo(() => sizes ? pageTops(sizes.heights, scale, PAGE_GAP) : null, [sizes, scale]);
  const widest = useMemo(() => sizes ? sizes.widths.reduce((most, value) => Math.max(most, value), 0) : 0, [sizes]);
  topsNow.current = tops;
  sizesNow.current = sizes;
  const scrollToPage = useCallback((page: number) => {
    if (scroller.current && tops) scroller.current.scrollTop = tops[page - 1] ?? 0;
  }, [tops]);
  const scrollToPageNow = useRef(scrollToPage);
  scrollToPageNow.current = scrollToPage;

  const learnSize = useCallback((page: number, size: PageSize) => {
    learnedSizes.current.set(page, size);
    if (flushFrame.current) return;
    flushFrame.current = requestAnimationFrame(() => {
      flushFrame.current = 0;
      const learned = learnedSizes.current;
      learnedSizes.current = new Map();
      const old = sizesNow.current;
      if (!old || withLearnedSizes(old, learned) === old) return;
      const element = scroller.current;
      const before = topsNow.current;
      if (element && before && !scrollAnchor.current) {
        const page = pageAt(before, element.scrollTop - PAGE_PADDING);
        scrollAnchor.current = { page, within: element.scrollTop - before[page - 1]! };
      }
      setSizes((old) => old && withLearnedSizes(old, learned));
    });
  }, []);

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    scrollAnchor.current = null;
    if (anchor && tops && scroller.current) scroller.current.scrollTop = tops[anchor.page - 1]! + anchor.within;
  }, [tops]);

  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    void (async () => {
      for (let page = 2; page <= pdf.numPages && !cancelled; page += 1) {
        const viewport = (await pdf.getPage(page).catch(() => null))?.getViewport({ scale: 1 });
        if (viewport && !cancelled) learnSize(page, usablePageSize(viewport.width, viewport.height));
      }
    })();
    return () => { cancelled = true; };
  }, [pdf, learnSize]);

  useEffect(() => {
    if (!pdf || !query.trim()) {
      setMatches([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const needle = foldCase(query).folded;
    const timer = setTimeout(() => void (async () => {
      const found: Match[] = [];
      for (let page = 1; page <= pdf.numPages && !cancelled && found.length < MAX_MATCHES; page += 1) {
        const { folded, origin } = foldCase(await pageText(page).catch(() => ""));
        const from = found.length;
        findInPage(folded, needle, page, found, MAX_MATCHES);
        for (let index = from; index < found.length; index += 1) {
          const match = found[index]!;
          found[index] = { ...match, start: origin[match.start]!, end: origin[match.end]! };
        }
        if (page % 20 === 0 && !cancelled) setMatches(found.slice());
      }
      if (cancelled) return;
      setMatches(found);
      setMatchIndex(0);
      setSearching(false);
      if (found[0]) scrollToPageNow.current(found[0].page);
    })(), 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pdf, query, pageText]);

  const stepMatch = (step: 1 | -1) => {
    if (matches.length === 0) return;
    const next = (matchIndex + step + matches.length) % matches.length;
    setMatchIndex(next);
    const match = matches[next];
    if (match) scrollToPage(match.page);
  };

  useEffect(() => {
    if (!onSelectionChange) return;
    const report = () => {
      const selection = document.getSelection();
      const anchor = selection?.anchorNode;
      const page = anchor && scroller.current?.contains(anchor) ? (anchor instanceof Element ? anchor : anchor.parentElement)?.closest<HTMLElement>("[data-pdf-page]") : null;
      const text = selection?.toString().trim() ?? "";
      onSelectionChange(page && text ? { text, page: Number(page.dataset.pdfPage) } : null);
    };
    document.addEventListener("selectionchange", report);
    return () => document.removeEventListener("selectionchange", report);
  }, [onSelectionChange]);

  useEffect(() => {
    const element = scroller.current;
    if (!element || !pdf || !tops) return;
    let top = element.scrollTop;
    let movedAt = -Infinity;
    let slowed: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      const now = performance.now();
      const elapsed = now - movedAt;
      if (elapsed < REST_MS && Math.abs(element.scrollTop - top) * RACE_VIEW_MS > element.clientHeight * elapsed) {
        setRacing(true);
        clearTimeout(slowed);
        slowed = setTimeout(() => setRacing(false), RACE_VIEW_MS);
      }
      top = element.scrollTop;
      movedAt = now;
      const view = pagesInView(element.scrollTop - PAGE_PADDING, element.clientHeight, tops, NEAR_MARGIN);
      setCurrentPage(view.current);
      setNearPages((old) => old[0] === view.first && old[1] === view.last ? old : [view.first, view.last]);
    };
    onScroll();
    element.addEventListener("scroll", onScroll, { passive: true });
    const resize = new ResizeObserver(onScroll);
    resize.observe(element);
    return () => {
      element.removeEventListener("scroll", onScroll);
      resize.disconnect();
      clearTimeout(slowed);
      setRacing(false);
    };
  }, [pdf, tops]);
  useEffect(() => setPageInput(String(currentPage)), [currentPage]);

  const changeZoom = (step: 1 | -1) => {
    const index = ZOOM_STEPS.findIndex((value) => value >= zoom - 0.001);
    const next = ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, (index === -1 ? ZOOM_STEPS.length - 1 : index) + step))];
    if (next) setZoom(next);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      setFindOpen(true);
      requestAnimationFrame(() => findInput.current?.select());
    } else if ((event.ctrlKey || event.metaKey) && (event.key === "=" || event.key === "+")) {
      event.preventDefault();
      changeZoom(1);
    } else if ((event.ctrlKey || event.metaKey) && event.key === "-") {
      event.preventDefault();
      changeZoom(-1);
    } else if (print && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
      event.preventDefault();
      print();
    }
  };

  const current = matches[matchIndex];
  const pageMatches = useMemo(() => {
    const byPage = new Map<number, Match[]>();
    for (const match of matches) {
      const list = byPage.get(match.page);
      if (list) list.push(match);
      else byPage.set(match.page, [match]);
    }
    return byPage;
  }, [matches]);

  if (!pdf || !sizes || !tops) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("markdown.loading")}</div>;
  return <div className={cn("flex flex-col gap-2", fill && "min-h-0 flex-1")} onKeyDown={onKeyDown}>
    <div className="flex flex-wrap items-center gap-1 text-[12px] text-ink-secondary">
      <form className="flex items-center gap-1" onSubmit={(event) => {
        event.preventDefault();
        const page = Math.min(pdf.numPages, Math.max(1, Number.parseInt(pageInput, 10) || 1));
        scrollToPage(page);
        setPageInput(String(page));
      }}>
        <input aria-label={t("pdf.page")} inputMode="numeric" value={pageInput} onChange={(event) => setPageInput(event.target.value)} onBlur={() => setPageInput(String(currentPage))}
          className="w-10 rounded-md border border-hairline/50 bg-inset px-1.5 py-1 text-center text-ink tabular-nums" />
        <span className="tabular-nums">{t("pdf.ofPages", { count: pdf.numPages })}</span>
      </form>
      <span className="flex-1" />
      <button type="button" className="table-action" aria-label={t("pdf.zoomOut")} title={t("pdf.zoomOut")} disabled={zoom <= ZOOM_STEPS[0]!} onClick={() => changeZoom(-1)}><Minus size={14} /></button>
      <button type="button" className="min-w-11 rounded-md px-1 py-1 tabular-nums hover:bg-raised" title={t("pdf.fitWidth")} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
      <button type="button" className="table-action" aria-label={t("pdf.zoomIn")} title={t("pdf.zoomIn")} disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!} onClick={() => changeZoom(1)}><Plus size={14} /></button>
      {print && <button type="button" className="table-action" aria-label={t("pdf.print")} title={t("pdf.print")} onClick={print}><Printer size={14} /></button>}
      <button type="button" className="table-action" aria-label={t("pdf.find")} title={t("pdf.find")} aria-pressed={findOpen} onClick={() => {
        setFindOpen(!findOpen);
        if (!findOpen) requestAnimationFrame(() => findInput.current?.focus());
      }}><Search size={14} /></button>
    </div>
    {findOpen && <div className="flex items-center gap-1 rounded-lg border border-hairline/50 bg-inset px-2 py-1 text-[12px]">
      <Search size={13} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
      <input ref={findInput} type="search" aria-label={t("pdf.find")} placeholder={t("pdf.find")} value={query} onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); stepMatch(event.shiftKey ? -1 : 1); }
          else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setFindOpen(false); setQuery(""); }
        }}
        className="min-w-0 flex-1 bg-transparent py-1 text-ink outline-none" />
      <span role="status" className="shrink-0 tabular-nums text-ink-secondary">{query.trim() ? searching && matches.length === 0 ? t("pdf.searching") : matches.length === 0 ? t("pdf.noMatches") : t("pdf.matchCount", { current: matchIndex + 1, total: matches.length }) : ""}</span>
      <button type="button" className="table-action" aria-label={t("pdf.previousMatch")} title={t("pdf.previousMatch")} disabled={matches.length === 0} onClick={() => stepMatch(-1)}><ChevronUp size={14} /></button>
      <button type="button" className="table-action" aria-label={t("pdf.nextMatch")} title={t("pdf.nextMatch")} disabled={matches.length === 0} onClick={() => stepMatch(1)}><ChevronDown size={14} /></button>
      <button type="button" className="table-action" aria-label={t("pdf.closeFind")} title={t("pdf.closeFind")} onClick={() => { setFindOpen(false); setQuery(""); }}><X size={14} /></button>
    </div>}
    <div ref={scroller} tabIndex={0} aria-label={t("pdf.document")} data-pdf-viewer data-commentable="page"
      className={cn(previewHeight(fill), "relative overflow-auto rounded-lg border border-hairline/40 bg-inset p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60")}>
      <div className="relative mx-auto min-w-full" style={{ height: tops[pdf.numPages]! - PAGE_GAP, width: Math.floor(widest * scale) }}>
        {width > 0 && nearPages[0] > 0 && Array.from({ length: nearPages[1] - nearPages[0] + 1 }, (_, index) => {
          const number = nearPages[0] + index;
          return <div key={number} className="absolute inset-x-0 flex justify-center" style={{ top: tops[number - 1] }}>
            <PdfPage pdf={pdf} number={number} scale={scale} size={{ width: sizes.widths[number - 1]!, height: sizes.heights[number - 1]! }} onSize={learnSize} near={!racing}
              matches={pageMatches.get(number)} current={current?.page === number ? current : undefined} />
          </div>;
        })}
      </div>
    </div>
    {printFrame}
  </div>;
}

/** Prints through the browser's own PDF viewer, kept out of sight: it prints every page of the file as it is, where the
 * pages here are pictures of the few near the view. Null in a browser without one, such as Chrome on Android.
 * `onBlocked`: the browser keeps its viewer out of this page's reach. */
function usePrint(data: Blob, onBlocked: () => void): { print: (() => void) | null; printFrame: ReactNode } {
  const frame = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => url === null ? undefined : () => URL.revokeObjectURL(url), [url]);
  const printLoaded = () => {
    try {
      frame.current?.contentWindow?.print();
    } catch {
      onBlocked();
    }
  };
  return {
    print: navigator.pdfViewerEnabled === false ? null : () => url === null ? setUrl(URL.createObjectURL(data)) : printLoaded(),
    printFrame: url && <iframe ref={frame} src={url} onLoad={printLoaded} referrerPolicy="no-referrer" title={t("pdf.print")} aria-hidden="true" tabIndex={-1} className="pointer-events-none fixed size-0 opacity-0" />,
  };
}

function useRoomWidth(box: RefObject<HTMLElement | null>, shown: boolean): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = box.current;
    if (!shown || !element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      return Math.max(0, element.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0));
    };
    setWidth(measure());
    // A ResizeObserver calls back after layout and before paint; React would otherwise render the new width a frame later.
    const observer = new ResizeObserver(() => flushSync(() => setWidth(measure())));
    observer.observe(element);
    return () => observer.disconnect();
  }, [box, shown]);
  return width;
}

function withLearnedSizes(old: PageSizes, learned: Map<number, PageSize>): PageSizes {
  const widths = old.widths.slice();
  const heights = old.heights.slice();
  let changed = false;
  for (const [number, { width, height }] of learned) {
    if (widths[number - 1] === width && heights[number - 1] === height) continue;
    widths[number - 1] = width;
    heights[number - 1] = height;
    changed = true;
  }
  return changed ? { widths, heights } : old;
}

function PdfPage({ pdf, number, scale, size, onSize, near, matches, current }: {
  pdf: PDFDocumentProxy; number: number; scale: number; size: PageSize; onSize: (page: number, size: PageSize) => void;
  near: boolean; matches: Match[] | undefined; current: Match | undefined;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayerHost = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [textLayer, setTextLayer] = useState<TextLayer | null>(null);
  const [links, setLinks] = useState<Array<{ url: string; rect: number[] }>>([]);
  const [broken, setBroken] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!near || page) return;
    let cancelled = false;
    void pdf.getPage(number).then((loaded) => {
      if (cancelled) return;
      const viewport = loaded.getViewport({ scale: 1 });
      onSize(number, usablePageSize(viewport.width, viewport.height));
      setPage(loaded);
    }).catch(() => { if (!cancelled) setBroken(true); });
    return () => { cancelled = true; };
  }, [near, page, pdf, number, onSize, attempt]);

  useEffect(() => {
    if (!page) return;
    let cancelled = false;
    void page.getAnnotations({ intent: "display" }).then((annotations) => {
      if (!cancelled) setLinks(pageLinks(annotations));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [page]);

  const viewport = useMemo(() => page?.getViewport({ scale }), [page, scale]);

  useEffect(() => {
    if (!near || !page || !viewport || !canvas.current || !textLayerHost.current) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const target = canvas.current;
    target.width = Math.floor(viewport.width * ratio);
    target.height = Math.floor(viewport.height * ratio);
    const context = target.getContext("2d");
    if (!context) return;
    let render: RenderTask | null = page.render({ canvasContext: context, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
    render.promise.catch((error: unknown) => {
      if (!(error instanceof Error && error.name === "RenderingCancelledException")) setBroken(true);
    }).finally(() => { render = null; });
    const host = textLayerHost.current;
    host.replaceChildren();
    host.style.setProperty("--scale-factor", String(scale));
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: host, viewport });
    let cancelled = false;
    void layer.render().then(() => { if (!cancelled) setTextLayer(layer); }).catch(() => undefined);
    return () => {
      cancelled = true;
      render?.cancel();
      layer.cancel();
      setTextLayer(null);
      target.width = 0;
      target.height = 0;
      host.replaceChildren();
    };
  }, [near, page, viewport, scale]);

  // pdf.js keeps every picture it decoded for a page until told otherwise; declared after the drawing, so that has stopped.
  useEffect(() => page ? () => void page.cleanup() : undefined, [page]);

  useEffect(() => {
    if (!textLayer) return;
    highlightMatches(textLayer, matches ?? [], current);
    if (current) frame.current?.querySelector("mark[data-current]")?.scrollIntoView({ block: "center" });
  }, [textLayer, matches, current]);

  return <div ref={frame} data-pdf-page={number} className="relative shrink-0 bg-white shadow-sm ring-1 ring-ink/10"
    style={{ width: Math.floor(size.width * scale), height: Math.floor(size.height * scale) }}>
    <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 h-full w-full" />
    <div ref={textLayerHost} className="textLayer" />
    {broken && <div role="alert" className="absolute inset-x-0 top-6 z-[3] flex flex-col items-center gap-2 p-4 text-center text-[13px] text-ink-secondary">
      {t("pdf.pageFailed")}
      <button type="button" className="ui-button ui-button-sm ui-button-pill" onClick={() => {
        setBroken(false);
        setPage(null);
        setAttempt((count) => count + 1);
      }}>{t("chat.retry")}</button>
    </div>}
    {viewport && links.map((link, index) => {
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(link.rect);
      return <a key={index} href={link.url} target="_blank" rel="noreferrer noopener" title={link.url} aria-label={link.url}
        className="absolute z-[2] hover:bg-accent/15" style={{ left: Math.min(x1!, x2!), top: Math.min(y1!, y2!), width: Math.abs(x2! - x1!), height: Math.abs(y2! - y1!) }} />;
    })}
  </div>;
}

/** Wraps each match in the page's text spans in a mark, the way pdf.js's own viewer does. */
function highlightMatches(layer: TextLayer, matches: Match[], current: Match | undefined) {
  const divs = layer.textDivs;
  const strings = layer.textContentItemsStr;
  let offset = 0;
  divs.forEach((div, index) => {
    const text = strings[index] ?? "";
    const start = offset;
    const end = offset + text.length;
    offset = end;
    const inside = matches.filter((match) => match.start < end && match.end > start);
    if (inside.length === 0) {
      if (div.childElementCount > 0) div.textContent = text;
      return;
    }
    const parts: Node[] = [];
    let cursor = 0;
    for (const match of inside) {
      const from = Math.max(0, match.start - start);
      const to = Math.min(text.length, match.end - start);
      if (from > cursor) parts.push(document.createTextNode(text.slice(cursor, from)));
      const mark = document.createElement("mark");
      mark.textContent = text.slice(from, to);
      if (current && match.start === current.start && match.page === current.page) mark.dataset.current = "";
      parts.push(mark);
      cursor = to;
    }
    if (cursor < text.length) parts.push(document.createTextNode(text.slice(cursor)));
    div.replaceChildren(...parts);
  });
}
