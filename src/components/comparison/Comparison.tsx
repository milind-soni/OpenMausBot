import { useId, useState } from "react";
import { ArrowUpRight, Calculator } from "lucide-react";
import { cn } from "@/lib/cn";
import { appendComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { TemplateModal } from "../TemplateCard";
import { openConversationDialog } from "../conversation-share/conversation-share";
import { blank, compare, editFields, importQuotes, MAX_STAYS, money, revisedTable, type Field, type Input } from "./stays";
import { another, describe, showSaving } from "./view";

export function Comparison({ text, draftId }: { text?: string; draftId?: string }) {
  const input = text === undefined ? blank() : importQuotes(text);
  if (!input || (draftId === undefined && text && input.kind !== "imported" && !text.includes("|"))) return null;
  return <Prices key={text} input={input} draftId={draftId} />;
}

function Prices({ input, draftId }: { input: Input; draftId?: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [quotes, setQuotes] = useState(input.quotes);
  const edited = JSON.stringify(quotes) !== JSON.stringify(input.quotes);
  const [active, setActive] = useState(0);
  const selected = quotes[active]!;
  const result = compare(quotes, input.kind === "imported");
  const { headline, subtitle, summary } = describe(result);
  const close = () => setOpen(false);
  const edit = (field: Field, value: string) => setQuotes(quotes.map((row, i) => i === active ? { ...row, [field]: field === "currency" ? value.toUpperCase() : value } : row));
  const share = () => {
    if (!result.ok) return;
    close();
    openConversationDialog({ kind: "result", messageId: id, text: summary });
  };
  const start = () => {
    if (!result.ok) setActive(result.index);
    setOpen(true);
  };
  const manual = input.kind === "manual";
  return <>
    {manual ? <button type="button" className="ui-button ui-button-ghost" onClick={start}>{t("comparison.manual")}</button> :
      <button type="button" data-review-stays="" onClick={start} className="my-2 flex w-full max-w-lg items-center gap-3 rounded-xl border border-hairline bg-card px-4 py-3 text-start hover:bg-control">
        <Calculator size={18} className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 grow [overflow-wrap:anywhere]">
          <span className="block text-[15px] font-semibold">{headline}</span>
          <span className="block text-[13px] text-ink-secondary">{input.kind === "unreadable" ? t("comparison.fallback") : subtitle}</span>
        </span>
        <span className="flex items-center gap-1 text-[13px] font-medium">{t("comparison.review")}<ArrowUpRight size={14} /></span>
      </button>}
    {open && <TemplateModal title={t("comparison.title")} labelledBy={id} onClose={close} footer={<>
      <button type="button" className="ui-button ui-button-ghost me-auto" onClick={close}>{t("comparison.back")}</button>
      {draftId && <button type="button" disabled={!result.ok} className="ui-button ui-button-md" onClick={() => {
        appendComposerDraft(draftId, revisedTable(quotes, t("comparison.draftSource")));
        close();
      }}>{t("comparison.draft")}</button>}
      <button type="button" className="ui-button ui-button-md ui-button-primary" disabled={!result.ok} onClick={share}>{t("comparison.share")}</button>
    </>}>
      <div className="space-y-3 text-[13px]">
        <div className="rounded-xl bg-control px-3 py-2 tabular-nums" aria-live="polite">
          <p className="text-[16px] font-semibold [overflow-wrap:anywhere]">{headline}</p>
          <p className="text-ink-secondary">{subtitle}</p>
          {result.ok && <>
            {result.saving > 0 && <p className="mt-1 font-medium text-success">{showSaving(result)}</p>}
            <div className="mt-2 space-y-1">
              {result.sorted.map((row) => <button key={row.index} type="button" onClick={() => setActive(row.index)} className="relative flex w-full items-center justify-between gap-2 overflow-hidden rounded-md px-2 py-1 text-start hover:bg-inset">
                <span aria-hidden="true" className="absolute inset-y-0 start-0 bg-accent/10" style={{ width: (100 * row.total / result.sorted[result.sorted.length - 1]!.total) + "%" }} />
                <span className="relative truncate">{row.name}</span><span className="relative shrink-0 font-medium">{money(result.currency, row.total)}</span>
              </button>)}
            </div>
          </>}
        </div>
        <div className="flex flex-wrap gap-1">
          {quotes.map((row, index) => <button key={index} type="button" aria-pressed={active === index} onClick={() => setActive(index)}
            className={cn("ui-button max-w-36", index === active && "ui-button-primary")}>
            <span className="truncate">{row.stay || t("comparison.row", { number: index + 1 })}</span>
          </button>)}
          {quotes.length < MAX_STAYS && <button type="button" className="ui-button ui-button-ghost" onClick={() => { setActive(quotes.length); setQuotes([...quotes, another(selected)]); }}>{t("comparison.add")}</button>}
        </div>
        <p className="text-ink-secondary">{t("comparison.intro")}</p>
        <div className="grid grid-cols-2 gap-2" key={active}>
          {editFields.map((field) => <label key={field} className={cn("min-w-0", (field === "stay" || field === "source" || field === "quoted") && "col-span-2")}>
            {t(`comparison.${field}`)}
            {field === "source" ? <textarea className="mt-1 block w-full resize-y rounded-lg border border-hairline bg-inset p-2 text-[14px] text-ink focus:border-focus" rows={2} dir="auto" value={selected.source} maxLength={240} onChange={(event) => edit(field, event.target.value)} /> :
            <input className="mt-1 block h-9 w-full rounded-lg border border-hairline bg-inset px-2 text-[14px] text-ink focus:border-focus" dir="auto"
              value={selected[field]} type={field === "arrival" || field === "departure" ? "date" : "text"}
              inputMode={field === "guests" ? "numeric" : ["base", "fees", "quoted"].includes(field) ? "decimal" : "text"}
              maxLength={60} onChange={(event) => edit(field, event.target.value)} />}
          </label>)}
        </div>
        <p className="text-ink-secondary">{t("comparison.private")}</p>
        <div className="flex flex-wrap gap-2">
          {quotes.length > 2 && <button type="button" className="ui-button ui-button-ghost" onClick={() => { setQuotes(quotes.filter((_, index) => index !== active)); setActive(Math.max(0, active - 1)); }}>{t("comparison.remove")}</button>}
          {edited && <button type="button" className="ui-button ui-button-ghost" onClick={() => { setQuotes(input.quotes); setActive(0); }}>{t("comparison.reset")}</button>}
        </div>
      </div>
    </TemplateModal>}
  </>;
}
