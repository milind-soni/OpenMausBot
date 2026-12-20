import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { LoaderCircle, Minus, Plus } from "lucide-react";
import { FilePreviewLead, htmlPreviewDocument, previewHeight } from "../HtmlFilePreview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { OFFICE_WORKER_BUDGET_MS } from "@/lib/office-limits";
import { fitToWidth } from "@/lib/pdf-view";

export const PAGE_LAYOUT_MAX_BYTES = 8 * 1024 * 1024;
export const PAGE_LAYOUT_MAX_HTML = 1_500_000;

const UNSAFE_NODES = "script, iframe, object, embed, form, link, meta, base";
const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const PAGE_PAD = 16;

function nextZoom(zoom: number, step: 1 | -1): number {
  const index = ZOOM_STEPS.findIndex((value) => value >= zoom - 0.001);
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, (index === -1 ? ZOOM_STEPS.length - 1 : index) + step))] ?? zoom;
}

function skinToken(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function frameChrome(): string {
  const scheme = skinToken("--code-color-scheme", "dark");
  const scrollbar = skinToken("--color-scrollbar", "#3d3d3d");
  const ink = skinToken("--color-ink", "#f5f5f5");
  const inset = skinToken("--color-inset", "#1b1b1b");
  return `
html { color-scheme: ${scheme}; scrollbar-width: thin; scrollbar-color: ${scrollbar} transparent; background: ${inset}; }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 999px; background-clip: padding-box; background-color: ${scrollbar}; }
::-webkit-scrollbar-thumb:vertical { min-height: 40px; }
::-webkit-scrollbar-thumb:horizontal { min-width: 40px; }
::-webkit-scrollbar-thumb:hover, ::-webkit-scrollbar-thumb:active { border-width: 1px; background-color: color-mix(in srgb, ${scrollbar} 55%, ${ink}); }
::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
`;
}

/** The frame cannot read the app's CSS, so the document is styled with the skin's colours as they are now. */
function documentStyle(): string {
  return `<style>
${frameChrome()}
body { margin: 0; padding: 28px 32px; font: 15px/1.6 Calibri, "Segoe UI", system-ui, sans-serif; color: ${skinToken("--color-ink", "#1f1f1f")}; background: ${skinToken("--color-panel", "#fff")}; }
h1, h2, h3, h4 { line-height: 1.25; margin: 1.2em 0 0.5em; }
p { margin: 0 0 0.8em; }
img { max-width: 100%; height: auto; }
table { border-collapse: collapse; margin: 0 0 1em; font-size: 14px; }
td, th { border: 1px solid ${skinToken("--color-hairline", "#c8c8c8")}; padding: 6px 10px; vertical-align: top; }
tr:first-child td, th { background: ${skinToken("--color-raised", "#f3f3f3")}; font-weight: 600; }
td p, th p { margin: 0; }
a { color: ${skinToken("--color-accent", "#0b57d0")}; }
::highlight(omb-file-comment) { background-color: color-mix(in srgb, ${skinToken("--color-warning", "#b26b00")} 32%, transparent); }
@media (max-width: 480px) { body { padding: 18px; } }
</style>`;
}

export function pageLayoutFits(bytes: number, htmlChars: number): boolean {
  return bytes <= PAGE_LAYOUT_MAX_BYTES && htmlChars <= PAGE_LAYOUT_MAX_HTML;
}

/** Security: drop navigation and active content the sandboxed frame must never keep, including javascript: links. */
export function inertWordDocument(layout: Document): void {
  for (const node of layout.querySelectorAll(UNSAFE_NODES)) node.remove();
  for (const link of layout.querySelectorAll("a")) {
    link.removeAttribute("href");
    link.removeAttribute("target");
  }
  for (const node of layout.querySelectorAll("[src], [href], [xlink\\:href]")) {
    for (const name of ["src", "href", "xlink:href"] as const) {
      const value = node.getAttribute(name);
      if (value && !value.startsWith("data:")) node.removeAttribute(name);
    }
  }
  for (const node of layout.querySelectorAll("*")) {
    const names = Array.from(node.attributes, (attr) => attr.name);
    for (const name of names) {
      if (name.toLowerCase().startsWith("on") || name === "srcdoc") node.removeAttribute(name);
    }
  }
}

/** Keep generated styles and nodes inert until the script-free frame has loaded its CSP.
 * Never serialize document-supplied CSS back into HTML. */
export async function wordLayout(data: Uint8Array): Promise<Document> {
  const { renderAsync } = await import("docx-preview");
  const layout = document.implementation.createHTMLDocument();
  await renderAsync(data, layout.body, layout.head, {
    useBase64URL: true,
    renderAltChunks: false,
    ignoreLastRenderedPageBreak: false,
  });
  if (!layout.querySelector(".docx-wrapper > section.docx")) throw new Error("No pages");
  inertWordDocument(layout);
  return layout;
}

function WordPages({ layout, name, fill }: { layout: Document; name: string; fill: boolean }) {
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const pageWidth = useRef(0);
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;
  const applyFit = () => {
    const doc = frame?.contentDocument;
    if (!frame || !doc || !pageWidth.current) return;
    const room = Math.max(0, doc.documentElement.clientWidth - PAGE_PAD);
    const scale = fitToWidth(room, pageWidth.current) * zoomNow.current;
    for (const page of Array.from(doc.querySelectorAll<HTMLElement>(".docx-wrapper > section.docx"))) {
      page.style.setProperty("--fit", String(scale));
    }
  };
  useLayoutEffect(() => {
    const doc = frame?.contentDocument;
    if (!frame || !doc) return;
    for (const style of Array.from(doc.head.querySelectorAll("style"))) style.remove();
    doc.head.append(...Array.from(layout.head.querySelectorAll("style"), (style) => doc.importNode(style, true)));
    doc.body.replaceChildren(...Array.from(layout.body.childNodes, (node) => doc.importNode(node, true)));
    const style = doc.createElement("style");
    style.textContent = `
      ${frameChrome()}
      html, body { margin: 0; height: 100%; overflow: auto; color: black; background: ${skinToken("--color-inset", "#1b1b1b")}; }
      body .docx-wrapper { background: transparent; padding: 8px; gap: 12px; align-items: center; align-items: safe center; width: max-content; min-width: 100%; box-sizing: border-box; }
      body .docx-wrapper > section.docx { margin: 0; zoom: var(--fit); }
      ::highlight(omb-file-comment) { background-color: color-mix(in srgb, ${skinToken("--color-warning", "#b26b00")} 32%, transparent); }
    `;
    doc.head.append(style);
    frame.dispatchEvent(new Event("load"));
    const pages = Array.from(doc.querySelectorAll<HTMLElement>(".docx-wrapper > section.docx"));
    pageWidth.current = Math.max(1, ...pages.map((page) => page.offsetWidth));
    applyFit();
    const observer = new ResizeObserver(applyFit);
    observer.observe(frame);
    const onFrameKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        setZoom((current) => nextZoom(current, 1));
      } else if (event.key === "-") {
        event.preventDefault();
        setZoom((current) => nextZoom(current, -1));
      } else if (event.key === "0") {
        event.preventDefault();
        setZoom(1);
      }
    };
    doc.addEventListener("keydown", onFrameKey);
    return () => {
      observer.disconnect();
      doc.removeEventListener("keydown", onFrameKey);
    };
  }, [frame, layout]);
  useLayoutEffect(() => { applyFit(); }, [frame, zoom]);
  const changeZoom = (step: 1 | -1) => setZoom((current) => nextZoom(current, step));
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && (event.key === "=" || event.key === "+")) {
      event.preventDefault();
      changeZoom(1);
    } else if ((event.ctrlKey || event.metaKey) && event.key === "-") {
      event.preventDefault();
      changeZoom(-1);
    } else if ((event.ctrlKey || event.metaKey) && event.key === "0") {
      event.preventDefault();
      setZoom(1);
    }
  };
  const lead = useContext(FilePreviewLead);
  const zoomBar = <div className="flex items-center gap-1 text-[12px] text-ink-secondary" onKeyDown={onKeyDown}>
    <button type="button" className="table-action" aria-label={t("pdf.zoomOut")} title={t("pdf.zoomOut")} disabled={zoom <= ZOOM_STEPS[0]!} onClick={() => changeZoom(-1)}><Minus size={14} /></button>
    <button type="button" className="table-action min-w-11 px-1 tabular-nums" aria-label={t("pdf.fitWidth")} title={t("pdf.fitWidth")} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
    <button type="button" className="table-action" aria-label={t("pdf.zoomIn")} title={t("pdf.zoomIn")} disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!} onClick={() => changeZoom(1)}><Plus size={14} /></button>
  </div>;
  return <div className={cn(previewHeight(fill), "flex w-full flex-col")} onKeyDown={onKeyDown}>
    {lead && createPortal(zoomBar, lead)}
    <iframe data-commentable="passage" sandbox="allow-same-origin" referrerPolicy="no-referrer"
      srcDoc={htmlPreviewDocument("<body></body>")} onLoad={(event) => setFrame(event.currentTarget)}
      title={t("html.frameTitle", { name })} className="min-h-0 w-full flex-1 rounded-lg border border-hairline/40 bg-inset" />
  </div>;
}

export default function WordViewer({ data, name, fill = false }: { data: Uint8Array; name: string; fill?: boolean }) {
  const [layout, setLayout] = useState<Document | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState<"size" | "format" | null>(null);
  useEffect(() => {
    let active = true;
    let layoutBudget: ReturnType<typeof setTimeout> | undefined;
    setLayout(null);
    setHtml(null);
    setFailed(null);
    const worker = new Worker(new URL("../../lib/docx.worker.ts", import.meta.url), { type: "module" });
    const budget = setTimeout(() => {
      setFailed("size");
      worker.terminate();
    }, OFFICE_WORKER_BUDGET_MS);
    worker.onmessage = (event: MessageEvent<{ html?: string; error?: string }>) => {
      clearTimeout(budget);
      worker.terminate();
      const { html, error } = event.data;
      if (typeof html !== "string") {
        setFailed(error === "size" ? "size" : "format");
        return;
      }
      // Only parse after the worker has checked inflation and conversion limits.
      if (!pageLayoutFits(data.byteLength, html.length)) {
        setHtml(html);
        return;
      }
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!active) return;
        let settled = false;
        layoutBudget = setTimeout(() => {
          if (!active || settled) return;
          settled = true;
          setHtml(html);
        }, OFFICE_WORKER_BUDGET_MS);
        try {
          const result = await wordLayout(data);
          clearTimeout(layoutBudget);
          if (active && !settled) {
            settled = true;
            setLayout(result);
          }
        } catch {
          clearTimeout(layoutBudget);
          if (active && !settled) {
            settled = true;
            setHtml(html);
          }
        }
      })();
    };
    worker.onerror = () => {
      clearTimeout(budget);
      setFailed("format");
      worker.terminate();
    };
    const bytes = data.slice().buffer;
    worker.postMessage({ bytes }, [bytes]);
    return () => {
      active = false;
      clearTimeout(budget);
      clearTimeout(layoutBudget);
      worker.terminate();
    };
  }, [data]);
  if (failed) return <p role="alert" className="p-8 text-center text-sm text-ink-secondary">{t(failed === "size" ? "preview.tooLarge" : "word.cannotOpen")}</p>;
  if (layout) return <WordPages layout={layout} name={name} fill={fill} />;
  if (html === null) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("markdown.loading")}</div>;
  // Security: allow-same-origin without allow-scripts lets the app read the selection in the frame while nothing in it
  // runs. The frame's policy still blocks every request, and it still cannot submit forms, open windows or navigate the app.
  return <iframe data-commentable="passage" sandbox="allow-same-origin" referrerPolicy="no-referrer" srcDoc={htmlPreviewDocument(`${documentStyle()}${html}`)} title={t("html.frameTitle", { name })}
    className={cn(previewHeight(fill), "w-full rounded-lg border border-hairline/40 bg-panel")} />;
}
