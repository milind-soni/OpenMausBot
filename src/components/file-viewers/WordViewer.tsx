import { useContext, useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { LoaderCircle, Minus, Plus } from "lucide-react";
import { FilePreviewLead, htmlPreviewDocument, previewHeight } from "../HtmlFilePreview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { OFFICE_WORKER_BUDGET_MS } from "@/lib/office-limits";

const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function nextZoom(zoom: number, step: 1 | -1): number {
  const index = ZOOM_STEPS.findIndex((value) => value >= zoom - 0.001);
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, (index === -1 ? ZOOM_STEPS.length - 1 : index) + step))] ?? zoom;
}

/** The frame cannot read the app's CSS, so the document is styled with the skin's colours as they are now. */
function documentStyle(): string {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return `<style>
html { background: ${token("--color-inset", "#eee")}; }
body { box-sizing: border-box; width: min(210mm, 100vw); min-height: min(297mm, 141vw); margin: 0 auto; overflow-wrap: anywhere; padding: 28px 32px; font: 15px/1.6 Calibri, "Segoe UI", system-ui, sans-serif; color: ${token("--color-ink", "#1f1f1f")}; background: ${token("--color-panel", "#fff")}; }
br.omb-page-break { display: block; content: ""; margin: 2em 0; border-bottom: 1px dashed currentColor; break-after: page; }
h1, h2, h3, h4 { line-height: 1.25; margin: 1.2em 0 0.5em; }
p { margin: 0 0 0.8em; }
img { max-width: 100%; height: auto; }
table { border-collapse: collapse; margin: 0 0 1em; font-size: 14px; }
td, th { border: 1px solid ${token("--color-hairline", "#c8c8c8")}; padding: 6px 10px; vertical-align: top; }
tr:first-child td, th { background: ${token("--color-raised", "#f3f3f3")}; font-weight: 600; }
td p, th p { margin: 0; }
a { color: ${token("--color-accent", "#0b57d0")}; }
::highlight(omb-file-comment) { background-color: color-mix(in srgb, ${token("--color-warning", "#b26b00")} 32%, transparent); }
@media (max-width: 480px) { body { padding: 18px; } }
</style>`;
}

/** A Word file, turned into HTML by Mammoth in a worker and drawn in a script-free frame whose text the app can select
 * and comment on. */
export default function WordViewer({ data, name, fill = false }: { data: Uint8Array; name: string; fill?: boolean }) {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState<"size" | "format" | null>(null);
  useEffect(() => {
    setHtml(null);
    setFailed(null);
    const worker = new Worker(new URL("../../lib/docx.worker.ts", import.meta.url), { type: "module" });
    const budget = setTimeout(() => {
      setFailed("size");
      worker.terminate();
    }, OFFICE_WORKER_BUDGET_MS);
    worker.onmessage = (event: MessageEvent<{ html?: string; error?: string }>) => {
      clearTimeout(budget);
      if (typeof event.data.html === "string") setHtml(event.data.html);
      else setFailed(event.data.error === "size" ? "size" : "format");
      worker.terminate();
    };
    worker.onerror = () => {
      clearTimeout(budget);
      setFailed("format");
      worker.terminate();
    };
    const bytes = data.slice().buffer;
    worker.postMessage({ bytes }, [bytes]);
    return () => {
      clearTimeout(budget);
      worker.terminate();
    };
  }, [data]);
  const lead = useContext(FilePreviewLead);
  if (failed) return <p role="alert" className="p-8 text-center text-sm text-ink-secondary">{t(failed === "size" ? "preview.tooLarge" : "word.cannotOpen")}</p>;
  if (html === null) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("markdown.loading")}</div>;
  return <WordPage html={html} name={name} fill={fill} lead={lead} />;
}

function WordPage({ html, name, fill, lead }: { html: string; name: string; fill: boolean; lead: HTMLElement | null }) {
  const [zoom, setZoom] = useState(1);
  const [doc, setDoc] = useState<Document | null>(null);
  useEffect(() => {
    if (doc?.body) doc.body.style.zoom = String(zoom);
  }, [doc, zoom]);
  const changeZoom = (step: 1 | -1) => setZoom((current) => nextZoom(current, step));
  const onKeyDown = (event: ReactKeyboardEvent | KeyboardEvent) => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey)) return;
    if (event.key === "=" || event.key === "+") changeZoom(1);
    else if (event.key === "-") changeZoom(-1);
    else if (event.key === "0") setZoom(1);
    else return;
    event.preventDefault();
  };
  useEffect(() => {
    doc?.addEventListener("keydown", onKeyDown);
    return () => doc?.removeEventListener("keydown", onKeyDown);
  }, [doc]);
  const zoomBar = <div className="flex items-center gap-1 text-[12px] text-ink-secondary">
    <button type="button" className="table-action" aria-label={t("pdf.zoomOut")} title={t("pdf.zoomOut")} disabled={zoom <= ZOOM_STEPS[0]!} onClick={() => changeZoom(-1)}><Minus size={14} /></button>
    <button type="button" className="table-action min-w-11 px-1 tabular-nums" aria-label={t("pdf.fitWidth")} title={t("pdf.fitWidth")} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
    <button type="button" className="table-action" aria-label={t("pdf.zoomIn")} title={t("pdf.zoomIn")} disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!} onClick={() => changeZoom(1)}><Plus size={14} /></button>
  </div>;
  return <div className={cn(previewHeight(fill), "flex w-full flex-col")} onKeyDown={onKeyDown}>
    {lead ? createPortal(zoomBar, lead) : zoomBar}
    <iframe data-commentable="passage" sandbox="allow-same-origin" referrerPolicy="no-referrer"
      onLoad={(event) => setDoc(event.currentTarget.contentDocument)}
      srcDoc={htmlPreviewDocument(`${documentStyle()}${html}`)} title={t("html.frameTitle", { name })}
      className="min-h-0 w-full flex-1 rounded-lg border border-hairline/40 bg-inset" />
  </div>;
}
