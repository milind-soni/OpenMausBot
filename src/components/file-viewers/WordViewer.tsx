import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { htmlPreviewDocument, previewHeight } from "../HtmlFilePreview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { OFFICE_WORKER_BUDGET_MS } from "@/lib/office-limits";

/** The frame cannot read the app's CSS, so the document is styled with the skin's colours as they are now. */
function documentStyle(): string {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return `<style>
body { margin: 0; padding: 28px 32px; font: 15px/1.6 Calibri, "Segoe UI", system-ui, sans-serif; color: ${token("--color-ink", "#1f1f1f")}; background: ${token("--color-panel", "#fff")}; }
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
  if (failed) return <p role="alert" className="p-8 text-center text-sm text-ink-secondary">{t(failed === "size" ? "preview.tooLarge" : "word.cannotOpen")}</p>;
  if (html === null) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("markdown.loading")}</div>;
  // Security: allow-same-origin without allow-scripts lets the app read the selection in the frame while nothing in it
  // runs. The frame's policy still blocks every request, and it still cannot submit forms, open windows or navigate the app.
  return <iframe data-commentable="passage" sandbox="allow-same-origin" referrerPolicy="no-referrer" srcDoc={htmlPreviewDocument(`${documentStyle()}${html}`)} title={t("html.frameTitle", { name })}
    className={cn(previewHeight(fill), "w-full rounded-lg border border-hairline/40 bg-panel")} />;
}
