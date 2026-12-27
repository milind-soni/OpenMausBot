// The design canvas's own controls: Edit, Build and Export above the page, the tools while editing, and the panel of
// layers and properties beside it.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AlignCenter, AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignLeft, AlignRight, AlignStartHorizontal, AlignStartVertical, Check, Circle, Copy, Download, FlipHorizontal2,
  FlipVertical2, Group, Hammer, Image as ImageIcon, Italic, Loader2, MousePointer2, Pencil, Redo2, Square, SquarePlus, Trash2, Type, Underline, Undo2, Ungroup, X,
} from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { DesignAlign, DesignBoard, DesignLayer, DesignProp, DesignSelection, DesignTool } from "../../../shared/app-frame/design";
import { ASK_CHIP, ASK_CHIP_IDLE, ASK_CHIP_PICKED, ASK_PRIMARY_BUTTON } from "../AskCard";
import { Select } from "../Select";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { designFileName, fontRules, pictureForPage, picturesPdf, type PdfPicture } from "./design-files";
import { savingWords, type PageDesign } from "./page-design";

const ICON = "flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 disabled:hover:bg-transparent touch:size-10";
const ICON_ON = "bg-ink/[0.1] text-ink";
const FIELD = "h-7 w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-2 text-[13px] text-ink tabular-nums outline-none focus:border-accent/60 disabled:opacity-50 touch:h-10";

function IconButton({ label, on, onClick, disabled, children }: { label: string; on?: boolean; onClick(): void; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} {...(on === undefined ? {} : { "aria-pressed": on })} className={cn(ICON, on && ICON_ON)}>
      {children}
    </button>
  );
}

/** Names of the artboards for a menu, asked for as it opens. */
function useBoards(design: PageDesign, count: number): { boards: DesignBoard[]; ask(open: boolean): void } {
  const [boards, setBoards] = useState<DesignBoard[]>([]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => setBoards([]), [design.doc]);
  const ask = (open: boolean) => { if (open) void design.boards().then((next) => { if (mounted.current) setBoards(next); }).catch(() => {}); };
  return { boards: boards.length ? boards : Array.from({ length: count }, (_, index) => ({ name: `${t("design.kind.artboard")} ${index + 1}`, from: index, html: "" })), ask };
}

export function DesignActions({ design, count, title, canEdit, onBuild, onSave }: {
  design: PageDesign; count: number; title: string; canEdit: boolean;
  onBuild(board: DesignBoard): void;
  onSave(file: File): Promise<void>;
}) {
  const { boards, ask } = useBoards(design, count);
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const build = (index: number) => void design.boards().then((now) => { if (now[index]) onBuild(now[index]); }).catch(() => {});
  const save = async (picks: number[], type: "png" | "pdf", name: string) => {
    setExporting(true);
    setExportFailed(false);
    try {
      const fontCss = await design.read({ what: "fonts" }).then((fonts) => fontRules(fonts)).catch(() => "");
      const pictures: PdfPicture[] = [];
      for (const board of picks) pictures.push(await design.read({ what: "picture", board, type: type === "png" ? "image/png" : "image/jpeg", ...(fontCss ? { fontCss } : {}) }));
      const file = type === "pdf"
        ? new File([picturesPdf(pictures)], designFileName(name, "pdf"), { type: "application/pdf" })
        : new File([Uint8Array.from(atob(pictures[0]!.url.split(",")[1]!), (char) => char.charCodeAt(0))], designFileName(name, "png"), { type: "image/png" });
      await onSave(file);
    } catch {
      setExportFailed(true);
    } finally {
      setExporting(false);
    }
  };
  const editing = design.phase === "on";
  const exports = boards.flatMap((board, index) => (["png", "pdf"] as const).map((type) => ({
    key: `${type}:${index}`, label: `${board.name} · ${type.toUpperCase()}`, onSelect: () => void save([index], type, board.name),
  })));
  return (
    <div data-design-actions className="flex flex-wrap items-center justify-end gap-1">
      {exportFailed && <span role="alert" className="text-[12px] leading-4 text-danger">{t("design.exportFailed")}</span>}
      {design.failed && <span role="alert" className="text-[12px] leading-4 text-danger">{t("design.openFailed")}</span>}
      {canEdit && !editing && (
        <button type="button" data-design-edit className={cn(ASK_CHIP, ASK_CHIP_IDLE)} title={t("design.editHint")} disabled={design.phase === "opening"} onClick={() => void design.start()}>
          {design.phase === "opening" ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Pencil size={14} aria-hidden="true" />}
          {t(design.phase === "opening" ? "design.opening" : "design.edit")}
        </button>
      )}
      {canEdit && (count === 1 ? (
        <button type="button" data-design-build className={cn(ASK_CHIP, ASK_CHIP_IDLE)} title={t("design.buildHint")} onClick={() => build(0)}><Hammer size={14} aria-hidden="true" />{t("design.build")}</button>
      ) : (
        <SidebarPopoverMenu ariaLabel={t("design.pickBuild")} placement="below" align="end" triggerClassName={cn(ASK_CHIP, ASK_CHIP_IDLE)} triggerTitle={t("design.buildHint")} triggerLabel={t("design.build")} onOpenChange={ask}
          items={boards.map((board, index) => ({ key: String(index), label: board.name, onSelect: () => build(index) }))}
          renderTrigger={() => <><Hammer size={14} aria-hidden="true" />{t("design.build")}</>} />
      ))}
      <SidebarPopoverMenu ariaLabel={t("design.exportHint")} placement="below" align="end" triggerClassName={cn(ASK_CHIP, ASK_CHIP_IDLE)} triggerTitle={t("design.exportHint")} triggerLabel={t(exporting ? "design.exporting" : "design.export")} onOpenChange={ask}
        items={[...exports, ...(count > 1 ? [{ key: "all", label: t("design.exportAll"), separatorBefore: true, onSelect: () => void save(boards.map((_, index) => index), "pdf", title) }] : [])]}
        renderTrigger={() => <>{exporting ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}{t(exporting ? "design.exporting" : "design.export")}</>} />
    </div>
  );
}

const TOOLS: ReadonlyArray<{ tool: DesignTool; label: Parameters<typeof t>[0]; Icon: typeof Type }> = [
  { tool: "select", label: "design.tool.select", Icon: MousePointer2 },
  { tool: "text", label: "design.tool.text", Icon: Type },
  { tool: "rectangle", label: "design.tool.rectangle", Icon: Square },
  { tool: "ellipse", label: "design.tool.ellipse", Icon: Circle },
  { tool: "artboard", label: "design.tool.artboard", Icon: SquarePlus },
];

/** The tools while editing, in the place of the page's own toolbar. */
export function DesignToolbar({ design, onDone }: { design: PageDesign; onDone(): void }) {
  const { state, saving, run } = design;
  const picker = useRef<HTMLInputElement>(null);
  const [unread, setUnread] = useState(false);
  const pick = async (file: File | undefined) => {
    setUnread(false);
    if (!file) return;
    try { run({ do: "image", ...(await pictureForPage(file)) }); } catch { setUnread(true); }
  };
  return (
    <div data-design-toolbar role="toolbar" aria-label={t("design.tools")} className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
      <div className="flex items-center gap-0.5">
        {TOOLS.map(({ tool, label, Icon }) => (
          <IconButton key={tool} label={t(label)} {...(tool === "artboard" ? {} : { on: (state?.tool ?? "select") === tool })} onClick={() => run({ do: "tool", tool })}><Icon size={16} aria-hidden="true" /></IconButton>
        ))}
        <IconButton label={t("design.tool.image")} onClick={() => picker.current?.click()}><ImageIcon size={16} aria-hidden="true" /></IconButton>
        <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" aria-label={t("design.tool.image")}
          onChange={(event) => { void pick(event.target.files?.[0]); event.target.value = ""; }} />
      </div>
      <div className="flex items-center gap-0.5">
        <IconButton label={t("design.undo")} disabled={!state?.undo} onClick={() => run({ do: "undo" })}><Undo2 size={16} aria-hidden="true" /></IconButton>
        <IconButton label={t("design.redo")} disabled={!state?.redo} onClick={() => run({ do: "redo" })}><Redo2 size={16} aria-hidden="true" /></IconButton>
      </div>
      <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
        {unread && <span role="alert" className="text-[12px] leading-4 text-danger">{t("design.imageFailed")}</span>}
        {saving.state === "failed" ? (
          <span role="alert" className="flex items-center gap-2 text-[12px] leading-4 text-danger">
            <span dir="auto">{t("design.saveFailed", { reason: saving.reason })}</span>
            <button type="button" className={cn(ASK_CHIP, ASK_CHIP_IDLE)} onClick={design.retry}>{t("design.retry")}</button>
          </span>
        ) : <span role="status" data-design-saving className="text-[12px] leading-4 text-ink-tertiary">{savingWords(saving)}</span>}
        <button type="button" data-design-done className={ASK_PRIMARY_BUTTON} onClick={onDone}><Check size={14} aria-hidden="true" />{t("design.done")}</button>
      </div>
    </div>
  );
}

// ---- the panel -------------------------------------------------------------------------------------------------

const KIND: Record<DesignLayer["kind"], Parameters<typeof t>[0]> = { artboard: "design.kind.artboard", text: "design.kind.text", image: "design.kind.image", box: "design.kind.box" };
const KIND_ICON: Record<DesignLayer["kind"], typeof Type> = { artboard: SquarePlus, text: Type, image: ImageIcon, box: Square };

function Layers({ design }: { design: PageDesign }) {
  const layers = design.state?.layers ?? [];
  const list = useRef<HTMLDivElement>(null);
  const current = layers.findIndex((layer) => layer.selected);
  const currentId = layers[current]?.id;
  useEffect(() => { list.current?.querySelector("[aria-selected=true]")?.scrollIntoView?.({ block: "nearest" }); }, [currentId]);
  const go = (index: number) => {
    const layer = layers[Math.min(layers.length - 1, Math.max(0, index))];
    if (layer) design.run({ do: "select", layer: layer.id });
  };
  const onKey = (event: KeyboardEvent) => {
    const to = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: layers.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    go(to);
  };
  return (
    <div ref={list} role="listbox" aria-label={t("design.layers")} aria-multiselectable="true" tabIndex={0} onKeyDown={onKey} {...(currentId === undefined ? {} : { "aria-activedescendant": `design-layer-${currentId}` })}
      className="min-h-0 overflow-y-auto rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus">
      {layers.map((layer) => {
        const Icon = KIND_ICON[layer.kind];
        return (
          <div key={layer.id} id={`design-layer-${layer.id}`} role="option" aria-selected={layer.selected} title={layer.name}
            onClick={(event) => design.run({ do: "select", layer: layer.id, add: event.shiftKey || event.metaKey || event.ctrlKey })}
            style={{ paddingInlineStart: 8 + layer.depth * 12 }}
            className={cn("flex h-[30px] cursor-default items-center gap-2 rounded-md pe-2 text-[13px] leading-[18px] touch:h-10", layer.selected ? "bg-ink/[0.1] text-ink" : "text-ink-secondary hover:bg-ink/[0.06]", layer.depth === 0 && "font-medium text-ink")}>
            <Icon size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
            <bdi dir="auto" className="min-w-0 truncate">{layer.name}</bdi>
          </div>
        );
      })}
    </div>
  );
}

const rounded = (value: number) => String(Math.round(value * 100) / 100);

/** A number that follows the design until it is typed over; the arrow keys step it. */
function NumberField({ label, value, step = 1, min, max, onChange }: { label: string; value: number; step?: number; min?: number; max?: number; onChange(value: number): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const settle = (next: number) => onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, next)));
  const commit = () => {
    const typed = Number((draft ?? "").replace(",", "."));
    if (draft !== null && draft.trim() && Number.isFinite(typed) && rounded(typed) !== rounded(value)) settle(typed);
    setDraft(null);
  };
  return (
    <label className="flex min-w-0 flex-col gap-1 text-[12px] leading-4 text-ink-tertiary">
      {label}
      <input className={FIELD} inputMode="decimal" value={draft ?? rounded(value)} onChange={(event) => setDraft(event.target.value)} onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          else if (event.key === "Escape" && draft !== null) { event.preventDefault(); event.stopPropagation(); setDraft(null); }
          else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            setDraft(null);
            settle(value + step * (event.shiftKey ? 10 : 1) * (event.key === "ArrowUp" ? 1 : -1));
          }
        }} />
    </label>
  );
}

function ColorField({ label, value, note, clear, onChange, onClear }: { label: string; value: string; note?: ReactNode; clear?: string; onChange(value: string): void; onClear?(): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const typed = (draft ?? "").trim().replace(/^#?/, "#").toLowerCase();
    const full = /^#[0-9a-f]{3}$/.test(typed) ? `#${Array.from(typed.slice(1), (digit) => digit + digit).join("")}` : typed;
    if (draft !== null && /^#[0-9a-f]{6}$/.test(full) && full !== value) onChange(full);
    setDraft(null);
  };
  return (
    <div className="flex flex-col gap-1 text-[12px] leading-4 text-ink-tertiary">
      <span>{label}</span>
      <div className="flex items-center gap-1.5">
        <input type="color" aria-label={label} value={value || "#ffffff"} onChange={(event) => onChange(event.target.value)} className="size-7 shrink-0 cursor-pointer rounded-md border border-hairline/40 bg-transparent p-0.5 touch:size-10" />
        <input className={FIELD} aria-label={label} dir="ltr" spellCheck={false} value={draft ?? value} placeholder={t("design.noColor")} onChange={(event) => setDraft(event.target.value)} onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Enter") commit(); }} />
        {onClear && value && <IconButton label={clear ?? ""} onClick={onClear}><X size={14} aria-hidden="true" /></IconButton>}
      </div>
      {note}
    </div>
  );
}

/** Words that follow the design until they are typed over. */
function WordsField({ label, value, long, onChange }: { label: string; value: string; long?: boolean; onChange(value: string): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft.trim() && draft !== value) onChange(draft.trim());
    setDraft(null);
  };
  const shared = { dir: "auto" as const, value: draft ?? value, onBlur: commit };
  return (
    <label className="flex flex-col gap-1 text-[12px] leading-4 text-ink-tertiary">
      {label}
      {long
        ? <textarea {...shared} rows={2} onChange={(event) => setDraft(event.target.value)} className={cn(FIELD, "h-auto resize-y py-1 leading-[18px] touch:h-auto")} />
        : <input {...shared} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} className={FIELD} />}
    </label>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-[12px] font-medium leading-4 text-ink-tertiary">{title}</h3>
      {children}
    </section>
  );
}

const PAIR = "grid grid-cols-2 gap-2";
const ALIGN: ReadonlyArray<{ to: DesignAlign; Icon: typeof Type }> = [
  { to: "left", Icon: AlignStartVertical }, { to: "center", Icon: AlignCenterVertical }, { to: "right", Icon: AlignEndVertical },
  { to: "top", Icon: AlignStartHorizontal }, { to: "middle", Icon: AlignCenterHorizontal }, { to: "bottom", Icon: AlignEndHorizontal },
];
const GENERIC = ["system-ui", "sans-serif", "serif", "monospace"];
/** WCAG's floor for body text, which the rest of the app is held to. */
const READABLE = 4.5;

function Properties({ design, selection, count }: { design: PageDesign; selection: DesignSelection; count: number }) {
  const { run, state } = design;
  const set = (props: Partial<Record<DesignProp, string>>) => run({ do: "style", props });
  const px = (name: DesignProp) => (value: number) => set({ [name]: `${value}px` });
  const board = selection.kind === "artboard";
  const words = selection.kind === "text";
  const placed = board || selection.free;
  const fonts = [...new Set([selection.fontFamily, ...(state?.fonts ?? []), ...GENERIC])].filter(Boolean);
  const fontValue = (name: string) => (GENERIC.includes(name) ? name : `"${name.replace(/["\\]/g, "")}", system-ui, sans-serif`);
  return (
    <div className="flex flex-col gap-4 px-3 pb-3">
      <h2 className="text-[13px] font-medium leading-[18px] text-ink">{count > 1 ? t("design.many", { count }) : t(KIND[selection.kind])}</h2>
      {board && count === 1 && <WordsField label={t("design.name")} value={selection.name} onChange={(value) => run({ do: "name", value })} />}
      {words && count === 1 && selection.text !== null && <WordsField long label={t("design.words")} value={selection.text} onChange={(value) => run({ do: "text", value })} />}
      <Section title={t("design.actions")}>
        <div className="flex flex-wrap gap-0.5">
          <IconButton label={t("design.duplicate")} onClick={() => run({ do: "duplicate" })}><Copy size={16} aria-hidden="true" /></IconButton>
          <IconButton label={t("design.delete")} onClick={() => run({ do: "remove" })}><Trash2 size={16} aria-hidden="true" /></IconButton>
          {!board && <>
            <IconButton label={t("design.group")} onClick={() => run({ do: "group" })}><Group size={16} aria-hidden="true" /></IconButton>
            <IconButton label={t("design.ungroup")} disabled={!selection.group} onClick={() => run({ do: "ungroup" })}><Ungroup size={16} aria-hidden="true" /></IconButton>
            <IconButton label={t("design.flipX")} onClick={() => run({ do: "flip", axis: "x" })}><FlipHorizontal2 size={16} aria-hidden="true" /></IconButton>
            <IconButton label={t("design.flipY")} onClick={() => run({ do: "flip", axis: "y" })}><FlipVertical2 size={16} aria-hidden="true" /></IconButton>
          </>}
        </div>
      </Section>
      <Section title={t("design.size")}>
        <div className={PAIR}>
          <NumberField label={t("design.width")} value={selection.width} min={1} onChange={px("width")} />
          <NumberField label={t("design.height")} value={selection.height} min={1} onChange={px("height")} />
        </div>
      </Section>
      <Section title={t("design.position")}>
        {!board && (
          <button type="button" aria-pressed={selection.free} onClick={() => run({ do: "free", on: !selection.free })} className={cn(ASK_CHIP, "self-start", selection.free ? ASK_CHIP_PICKED : ASK_CHIP_IDLE)}>{t("design.free")}</button>
        )}
        {placed && <>
          {count === 1 && (
            <div className={PAIR}>
              <NumberField label={t("design.x")} value={selection.x} onChange={(x) => run({ do: "place", x })} />
              <NumberField label={t("design.y")} value={selection.y} onChange={(y) => run({ do: "place", y })} />
            </div>
          )}
          {(!board || count > 1) && (
            <div role="group" aria-label={t("design.align")} className="flex flex-wrap gap-0.5">
              {ALIGN.map(({ to, Icon }) => <IconButton key={to} label={t(`design.align.${to}`)} onClick={() => run({ do: "align", to })}><Icon size={16} aria-hidden="true" /></IconButton>)}
            </div>
          )}
        </>}
      </Section>
      {(words || board) && (
        <Section title={t("design.type")}>
          <Select size="sm" aria-label={t("design.font")} value={selection.fontFamily} onChange={(event) => set({ "font-family": fontValue(event.target.value) })}>
            {fonts.map((font) => <option key={font} value={font}>{font}</option>)}
          </Select>
          <div className={PAIR}>
            <NumberField label={t("design.fontSize")} value={selection.fontSize} min={1} max={600} onChange={px("font-size")} />
            <NumberField label={t("design.lineHeight")} value={selection.lineHeight} step={0.05} min={0.5} max={5} onChange={(value) => set({ "line-height": rounded(value) })} />
          </div>
          <NumberField label={t("design.weight")} value={selection.fontWeight} step={100} min={100} max={900} onChange={(value) => set({ "font-weight": String(Math.round(value)) })} />
          <div className="flex flex-wrap gap-0.5">
            {([["left", "design.textLeft", AlignLeft], ["center", "design.textCenter", AlignCenter], ["right", "design.textRight", AlignRight]] as const).map(([to, label, Icon]) => (
              <IconButton key={to} label={t(label)} on={selection.textAlign === to} onClick={() => set({ "text-align": to })}><Icon size={16} aria-hidden="true" /></IconButton>
            ))}
            <IconButton label={t("design.italic")} on={selection.italic} onClick={() => set({ "font-style": selection.italic ? "normal" : "italic" })}><Italic size={16} aria-hidden="true" /></IconButton>
            <IconButton label={t("design.underline")} on={selection.underline} onClick={() => set({ "text-decoration-line": selection.underline ? "none" : "underline" })}><Underline size={16} aria-hidden="true" /></IconButton>
          </div>
          <ColorField label={t("design.color")} value={selection.color} onChange={(color) => set({ color })}
            note={selection.contrast !== null && (
              <span data-design-contrast className={selection.contrast < READABLE ? "text-danger" : "text-ink-tertiary"}>{t(selection.contrast < READABLE ? "design.contrastPoor" : "design.contrastGood", { ratio: rounded(selection.contrast) })}</span>
            )} />
        </Section>
      )}
      <Section title={t("design.look")}>
        <ColorField label={t("design.fill")} value={selection.fill} onChange={(fill) => set({ "background-color": fill })} clear={t("design.clearFill")} onClear={() => set({ "background-color": "transparent" })} />
        <div className={PAIR}>
          <NumberField label={t("design.padding")} value={selection.padding} min={0} onChange={px("padding")} />
          {selection.layout && <NumberField label={t("design.gap")} value={selection.gap} min={0} onChange={px("gap")} />}
          <NumberField label={t("design.radius")} value={selection.radius} min={0} onChange={px("border-radius")} />
          <NumberField label={t("design.opacity")} value={selection.opacity * 100} min={0} max={100} onChange={(value) => set({ opacity: rounded(value / 100) })} />
          <NumberField label={t("design.borderWidth")} value={selection.borderWidth} min={0} onChange={px("border-width")} />
        </div>
        {selection.borderWidth > 0 && <ColorField label={t("design.border")} value={selection.borderColor} onChange={(color) => set({ "border-color": color })} />}
      </Section>
    </div>
  );
}

export function DesignPanel({ design }: { design: PageDesign }) {
  const selection = design.state?.selection;
  const count = design.state?.count ?? 0;
  return (
    <aside data-design-panel aria-label={t("design.properties")}
      className="flex h-60 w-full shrink-0 flex-col gap-2 border-t border-hairline/40 bg-panel @2xl:h-auto @2xl:w-64 @2xl:border-s @2xl:border-t-0">
      <div className="hidden max-h-[38%] min-h-0 shrink-0 flex-col gap-1 border-b border-hairline/40 px-2 py-2 @2xl:flex">
        <h2 className="px-2 text-[12px] font-medium leading-4 text-ink-tertiary">{t("design.layers")}</h2>
        <Layers design={design} />
      </div>
      {/* A new selection starts its fields afresh, so a half-typed value never lands on another layer. */}
      <div key={design.state?.layers.filter((layer) => layer.selected).map((layer) => layer.id).join()} className="min-h-0 flex-1 overflow-y-auto pt-2">
        {selection ? <Properties design={design} selection={selection} count={count} />
          : <p className="px-3 text-[13px] leading-[18px] text-ink-tertiary">{t("design.empty")}</p>}
      </div>
    </aside>
  );
}
