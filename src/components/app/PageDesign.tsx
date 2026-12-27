// The design canvas's own controls: Play, Build and Export above the page, and the panel of layers, properties and tweaks
// beside it.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AlignCenter, AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignLeft, AlignRight, AlignStartHorizontal, AlignStartVertical, Copy, Download, FlipHorizontal2,
  FlipVertical2, Frame, Group, Hammer, Image as ImageIcon, Italic, Loader2, PanelRight, Pencil, Play, Spline, Square, StickyNote, Trash2, Type, Underline, Ungroup, X,
} from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { DesignAlign, DesignBoard, DesignLayer, DesignProp, DesignSelection, DesignTweak } from "../../../shared/app-frame/design";
import { ASK_CHIP, ASK_CHIP_IDLE, ASK_CHIP_PICKED } from "../AskCard";
import { Segmented } from "../bot-panel/rows";
import { Switch } from "../SettingsPrimitives";
import { Select } from "../Select";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import type { PageDesign } from "./page-design";

export const ICON = "flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 disabled:hover:bg-transparent touch:size-10";
export const ICON_ON = "bg-ink/[0.1] text-ink";
const FIELD = "h-7 w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-2 text-[13px] text-ink tabular-nums outline-none focus:border-accent/60 disabled:opacity-50 touch:h-10";

export function IconButton({ label, keys, on, onClick, disabled, children }: { label: string; /** Its shortcut, for the tooltip. */ keys?: string; on?: boolean; onClick(): void; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={keys ? `${label} (${keys})` : label} disabled={disabled} onClick={onClick} {...(on === undefined ? {} : { "aria-pressed": on })} className={cn(ICON, on && ICON_ON)}>
      {children}
    </button>
  );
}

export type ExportKind = "png" | "pdf" | "html" | "allPng" | "allPdf";

export function DesignActions({ design, names, canEdit, exporting, panel, onPlay, onPanel, onBuild, onExport }: {
  design: PageDesign; names: string[]; canEdit: boolean; exporting: { busy: boolean; failed: boolean };
  /** Whether the properties are open; null where there are none. */
  panel: boolean | null;
  onPlay(): void;
  onPanel(): void;
  onBuild(board: DesignBoard): void;
  onExport(kind: ExportKind, board: number): void;
}) {
  const named = names.map((name, index) => name || `${t("design.kind.artboard")} ${index + 1}`);
  const build = (index: number) => void design.boards().then((now) => { if (now[index]) onBuild(now[index]); }).catch(() => {});
  return (
    <div data-design-actions className="flex flex-wrap items-center justify-end gap-1">
      {exporting.failed && <span role="alert" className="text-[12px] leading-4 text-danger">{t("design.exportFailed")}</span>}
      {design.failed && <span role="alert" className="text-[12px] leading-4 text-danger">{t("design.openFailed")}</span>}
      <button type="button" data-design-play className={cn(ASK_CHIP, ASK_CHIP_IDLE)} title={t("design.playHint")} onClick={onPlay}><Play size={14} aria-hidden="true" />{t("design.playAll")}</button>
      {canEdit && design.drawn && (
        <button type="button" data-design-edit className={cn(ASK_CHIP, ASK_CHIP_IDLE)} title={t("design.editStillHint")} onClick={() => void design.start(true)}><Pencil size={14} aria-hidden="true" />{t("design.editStill")}</button>
      )}
      {canEdit && (named.length === 1 ? (
        <button type="button" data-design-build className={cn(ASK_CHIP, ASK_CHIP_IDLE)} title={t("design.buildHint")} onClick={() => build(0)}><Hammer size={14} aria-hidden="true" />{t("design.build")}</button>
      ) : (
        <SidebarPopoverMenu ariaLabel={t("design.pickBuild")} placement="below" align="end" triggerClassName={cn(ASK_CHIP, ASK_CHIP_IDLE)} triggerTitle={t("design.buildHint")} triggerLabel={t("design.build")}
          items={named.map((name, index) => ({ key: String(index), label: name, onSelect: () => build(index) }))}
          renderTrigger={() => <><Hammer size={14} aria-hidden="true" />{t("design.build")}</>} />
      ))}
      <SidebarPopoverMenu ariaLabel={t("design.exportHint")} placement="below" align="end" triggerClassName={cn(ASK_CHIP, ASK_CHIP_IDLE)} triggerTitle={t("design.exportHint")} triggerLabel={t(exporting.busy ? "design.exporting" : "design.export")}
        items={[
          ...(named.length > 1 ? [{ key: "allPdf", label: t("design.exportAll"), onSelect: () => onExport("allPdf", 0) }, { key: "allPng", label: t("design.exportAllPng"), onSelect: () => onExport("allPng", 0) }] : []),
          ...named.slice(0, 12).map((name, index) => ({ key: `board:${index}`, label: name, chevron: true, separatorBefore: index === 0 && named.length > 1, onSelect: () => {}, submenu: exportItems((kind) => onExport(kind, index)) })),
        ]}
        renderTrigger={() => <>{exporting.busy ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}{t(exporting.busy ? "design.exporting" : "design.export")}</>} />
      {panel !== null && <IconButton label={t("design.panelHint")} on={panel} onClick={onPanel}><PanelRight size={16} aria-hidden="true" className="rtl:-scale-x-100" /></IconButton>}
    </div>
  );
}

export const exportItems = (pick: (kind: ExportKind) => void) => (["png", "pdf", "html"] as const).map((kind) => ({ key: kind, label: kind.toUpperCase(), onSelect: () => pick(kind) }));

// ---- the panel -------------------------------------------------------------------------------------------------

const KIND: Record<DesignLayer["kind"], Parameters<typeof t>[0]> = { artboard: "design.kind.artboard", note: "design.kind.note", drawing: "design.kind.drawing", text: "design.kind.text", image: "design.kind.image", box: "design.kind.box" };
const KIND_ICON: Record<DesignLayer["kind"], typeof Type> = { artboard: Frame, note: StickyNote, drawing: Spline, text: Type, image: ImageIcon, box: Square };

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
  const artboard = selection.kind === "artboard";
  const drawing = selection.kind === "drawing";
  const board = artboard || drawing || selection.kind === "note";
  const words = selection.kind === "text" || selection.kind === "note";
  const placed = board || selection.free;
  const fonts = [...new Set([selection.fontFamily, ...(state?.fonts ?? []), ...GENERIC])].filter(Boolean);
  const fontValue = (name: string) => (GENERIC.includes(name) ? name : `"${name.replace(/["\\]/g, "")}", system-ui, sans-serif`);
  return (
    <div className="flex flex-col gap-4 px-3 pb-3">
      <h2 className="text-[13px] font-medium leading-[18px] text-ink">{count > 1 ? t("design.many", { count }) : t(KIND[selection.kind])}</h2>
      {artboard && count === 1 && <WordsField label={t("design.name")} value={selection.name} onChange={(value) => run({ do: "name", value })} />}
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
      {drawing && <ColorField label={t("design.colorLine")} value={selection.color} onChange={(color) => set({ color })} />}
      {(words || artboard) && (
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
      {!drawing && <Section title={t("design.look")}>
        <ColorField label={t("design.fill")} value={selection.fill} onChange={(fill) => set({ "background-color": fill })} clear={t("design.clearFill")} onClear={() => set({ "background-color": "transparent" })} />
        <div className={PAIR}>
          <NumberField label={t("design.padding")} value={selection.padding} min={0} onChange={px("padding")} />
          {selection.layout && <NumberField label={t("design.gap")} value={selection.gap} min={0} onChange={px("gap")} />}
          <NumberField label={t("design.radius")} value={selection.radius} min={0} onChange={px("border-radius")} />
          <NumberField label={t("design.opacity")} value={selection.opacity * 100} min={0} max={100} onChange={(value) => set({ opacity: rounded(value / 100) })} />
          <NumberField label={t("design.borderWidth")} value={selection.borderWidth} min={0} onChange={px("border-width")} />
        </div>
        {selection.borderWidth > 0 && <ColorField label={t("design.border")} value={selection.borderColor} onChange={(color) => set({ "border-color": color })} />}
      </Section>}
    </div>
  );
}

function Tweak({ tweak, onChange }: { tweak: DesignTweak; onChange(value: string): void }) {
  const { label, value, options, unit } = tweak;
  if (tweak.type === "color") {
    return (
      <div className="flex flex-col gap-2">
        <ColorField label={label} value={/^#[0-9a-f]{6}$/i.test(value) ? value : ""} onChange={onChange} />
        {options.length > 0 && (
          <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
            {options.map((option) => (
              <button key={option.value} type="button" aria-label={option.label} title={option.label} aria-pressed={option.value.toLowerCase() === value.toLowerCase()} onClick={() => onChange(option.value)}
                style={{ backgroundColor: option.value }} className="size-6 rounded-full border border-hairline aria-pressed:outline-2 aria-pressed:outline-offset-2 aria-pressed:outline-focus touch:size-10" />
            ))}
          </div>
        )}
      </div>
    );
  }
  if (tweak.type === "range") {
    const number = parseFloat(value) || 0;
    return (
      <label className="flex flex-col gap-1 text-[12px] leading-4 text-ink-tertiary">
        <span className="flex justify-between gap-2"><span className="truncate">{label}</span><span className="tabular-nums text-ink-secondary">{rounded(number)}{unit}</span></span>
        <input type="range" min={tweak.min} max={tweak.max} step={tweak.step} value={number} aria-valuetext={`${rounded(number)}${unit}`} onChange={(event) => onChange(`${event.target.value}${unit}`)} className="h-7 w-full accent-ink touch:h-10" />
      </label>
    );
  }
  if (tweak.type === "switch" && options.length === 2) {
    const on = value === options[0]!.value;
    return (
      <div className="flex min-h-7 items-center justify-between gap-2 text-[13px] leading-[18px] text-ink">
        <span className="truncate">{label}</span>
        <Switch checked={on} aria-label={label} onClick={() => onChange(options[on ? 1 : 0]!.value)} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1 text-[12px] leading-4 text-ink-tertiary">
      <span>{label}</span>
      {options.length > 3
        ? <Select size="sm" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</Select>
        : <Segmented options={options} value={value} onChange={onChange} label={label} attr="data-tweak-choice" />}
    </div>
  );
}

export function DesignPanel({ design }: { design: PageDesign }) {
  const { state, run } = design;
  const selection = state?.selection;
  const count = state?.count ?? 0;
  const tweaks = state?.tweaks ?? [];
  const [tab, setTab] = useState<"properties" | "tweaks">("properties");
  const showTweaks = tab === "tweaks" && tweaks.length > 0;
  return (
    <aside data-design-panel aria-label={t("design.properties")}
      className="flex h-60 w-full shrink-0 flex-col gap-2 border-t border-hairline/40 bg-panel @2xl:h-auto @2xl:w-64 @2xl:border-s @2xl:border-t-0">
      {tweaks.length > 0 && (
        <div className="px-3 pt-3"><Segmented label={t("design.panel")} attr="data-design-tab" value={showTweaks ? "tweaks" : "properties"} onChange={setTab}
          options={[{ value: "properties", label: t("design.properties") }, { value: "tweaks", label: t("design.tweaks") }]} /></div>
      )}
      {showTweaks ? (
        <div data-design-tweaks className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 py-2">
          {tweaks.map((tweak) => <Tweak key={tweak.name} tweak={tweak} onChange={(value) => run({ do: "tweak", name: tweak.name, value })} />)}
        </div>
      ) : <>
        <div className="hidden max-h-[38%] min-h-0 shrink-0 flex-col gap-1 border-b border-hairline/40 px-2 py-2 @2xl:flex">
          <h2 className="px-2 text-[12px] font-medium leading-4 text-ink-tertiary">{t("design.layers")}</h2>
          <Layers design={design} />
        </div>
        {/* A new selection starts its fields afresh, so a half-typed value never lands on another layer. */}
        <div key={state?.layers.filter((layer) => layer.selected).map((layer) => layer.id).join()} className="min-h-0 flex-1 overflow-y-auto pt-2">
          {selection ? <Properties design={design} selection={selection} count={count} />
            : <p className="px-3 text-[13px] leading-[18px] text-ink-tertiary">{t("design.empty")}</p>}
        </div>
      </>}
    </aside>
  );
}
