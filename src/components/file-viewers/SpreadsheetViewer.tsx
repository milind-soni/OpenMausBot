import { useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { RichTable } from "../RichTable";
import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { OFFICE_WORKER_BUDGET_MS } from "@/lib/office-limits";
import { cellName } from "@/lib/sheet-cells";
import type { SheetData } from "@/lib/xlsx-sheets";

/** A workbook read by SheetJS in a worker: its first rows show while the rest is read, one tab per sheet. */
export default function SpreadsheetViewer({ data, name }: { data: Uint8Array; name: string }) {
  const [sheets, setSheets] = useState<SheetData[] | null>(null);
  const [partial, setPartial] = useState(true);
  const [failed, setFailed] = useState<"size" | "format" | null>(null);
  const [active, setActive] = useState(0);
  useEffect(() => {
    setSheets(null);
    setFailed(null);
    setPartial(true);
    const worker = new Worker(new URL("../../lib/xlsx.worker.ts", import.meta.url), { type: "module" });
    const stop = (reason: "size" | "format") => {
      setFailed(reason);
      worker.terminate();
    };
    const budget = setTimeout(() => stop("size"), OFFICE_WORKER_BUDGET_MS);
    worker.onmessage = (event: MessageEvent<{ sheets?: SheetData[]; partial?: boolean; error?: string }>) => {
      if (!event.data.sheets) {
        clearTimeout(budget);
        stop(event.data.error === "size" ? "size" : "format");
        return;
      }
      setSheets(event.data.sheets);
      setPartial(Boolean(event.data.partial));
      if (!event.data.partial) {
        clearTimeout(budget);
        worker.terminate();
      }
    };
    worker.onerror = () => {
      clearTimeout(budget);
      stop("format");
    };
    const bytes = data.slice().buffer;
    worker.postMessage({ bytes }, [bytes]);
    return () => {
      clearTimeout(budget);
      worker.terminate();
    };
  }, [data]);
  const sheet = sheets?.[Math.min(active, sheets.length - 1)];
  const table = useMemo(() => {
    if (!sheet) return null;
    const width = Math.max(1, ...sheet.rows.map((row) => row.length));
    const [head = [], ...body] = sheet.rows;
    return {
      columns: Array.from({ length: width }, (_, index) => ({ text: head[index] ?? "" })),
      rows: body.map((row) => Array.from({ length: width }, (_, index) => ({ text: row[index] ?? "" }))),
    };
  }, [sheet]);
  if (failed && !(failed === "size" && sheets?.length)) return <p role="alert" className="p-8 text-center text-sm text-ink-secondary">{t(failed === "size" ? "preview.tooLarge" : "table.invalid")}</p>;
  if (sheets?.length === 0 && !partial) return <p role="status" className="p-8 text-center text-sm text-ink-secondary">{t("table.empty")}</p>;
  if (!sheets || !table || !sheet) return <div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("table.loading")}</div>;
  const loading = partial && !failed;
  const count = (value: number) => value.toLocaleString(intlLocale());
  const cut = t("sheet.truncated", { count: count(table.rows.length), columns: count(table.columns.length) });
  const notice = loading ? t("sheet.readingRest", { count: count(table.rows.length) })
    : failed ? `${cut} ${t("preview.tooLarge")}`
      : sheet.truncated || sheet.columnsCut ? cut : null;
  return <div className="flex min-w-0 flex-col gap-2">
    {sheets.length > 1 && <div role="tablist" aria-label={t("sheet.tabs")} className="flex gap-1 overflow-x-auto">
      {sheets.map((each, index) => (
        <button key={each.name} type="button" role="tab" aria-selected={index === active} onClick={() => setActive(index)}
          className={cn("shrink-0 rounded-md px-2.5 py-1 text-[12px]", index === active ? "bg-raised font-medium text-ink" : "text-ink-secondary hover:bg-raised/60")}>{each.name}</button>
      ))}
    </div>}
    {notice && <p role="status" className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
      {loading && <LoaderCircle size={12} className="animate-spin" />}{notice}
    </p>}
    <div data-commentable="cells" data-sheet={sheet.name} className="min-w-0">
      <RichTable key={sheet.name} {...table} name={name} expanded downloadable={false} cellName={(row, column) => cellName(sheet, row === null ? 0 : row + 1, column)} />
    </div>
  </div>;
}
