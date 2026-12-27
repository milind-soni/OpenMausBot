// What floats over an open canvas: its tools, the box that asks the bot about a part, and the player that shows the
// designs one at a time. Beside them the menus for the canvas's pages and for the other pages of the chat.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Circle, Frame, Hand, Image as ImageIcon, LayoutGrid, Maximize2, MessageCircle, Minimize2, MousePointer2, MoveUpRight, Pencil, Plus, Redo2, RotateCcw, Slash, Sparkles,
  Square, StickyNote, Trash2, Type, Undo2, X,
} from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { askForPage } from "@/lib/open-page";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { AppDocument } from "../../../shared/app";
import type { CanvasState } from "../../../shared/app-frame/canvas";
import type { DesignTool } from "../../../shared/app-frame/design";
import { POINT_LIMITS, type PointedPart } from "../../../shared/app-frame/point";
import { ASK_CHIP, ASK_CHIP_IDLE, ASK_PRIMARY_BUTTON } from "../AskCard";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { AppFrame, type AppFrameHandle } from "./AppFrame";
import { designFileName, fontRules, oneBoard, pictureForPage, picturesPdf, zipOf, type PdfPicture } from "./design-files";
import { usePageCanvas } from "./page-canvas";
import type { PageDesign } from "./page-design";
import { exportItems, ICON, IconButton, type ExportKind } from "./PageDesign";

const FLOAT = "pointer-events-auto flex max-w-full items-center gap-0.5 overflow-x-auto rounded-xl border border-hairline/50 bg-menu p-1 shadow-(--shadow-float) [scrollbar-width:none]";
const GAP = <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-hairline/60" />;

const SHAPES: ReadonlyArray<{ tool: DesignTool; label: Parameters<typeof t>[0]; Icon: typeof Type }> = [
  { tool: "rectangle", label: "design.tool.rectangle", Icon: Square }, { tool: "ellipse", label: "design.tool.ellipse", Icon: Circle },
  { tool: "line", label: "design.tool.line", Icon: Slash }, { tool: "arrow", label: "design.tool.arrow", Icon: MoveUpRight },
];
const TOOLS: ReadonlyArray<{ tool: DesignTool; label: Parameters<typeof t>[0]; keys: string; Icon: typeof Type }> = [
  { tool: "select", label: "design.tool.select", keys: "V", Icon: MousePointer2 }, { tool: "hand", label: "design.tool.hand", keys: "H", Icon: Hand },
  { tool: "text", label: "design.tool.text", keys: "T", Icon: Type }, { tool: "artboard", label: "design.tool.artboard", keys: "A", Icon: Frame },
  { tool: "note", label: "design.tool.note", keys: "N", Icon: StickyNote }, { tool: "pencil", label: "design.tool.pencil", keys: "P", Icon: Pencil },
];

/** The tools at the foot of the canvas. Without editing, only those that ask the bot. */
export function CanvasTools({ design, botName, commenting, onComment, onAsk }: { design: PageDesign; botName: string; commenting: boolean; onComment(): void; onAsk(): void }) {
  const { state, run } = design;
  const picker = useRef<HTMLInputElement>(null);
  const [unread, setUnread] = useState(false);
  const pick = async (file: File | undefined) => {
    setUnread(false);
    if (!file) return;
    try { run({ do: "image", ...(await pictureForPage(file)) }); } catch { setUnread(true); }
  };
  const tool = commenting ? null : state?.tool ?? "select";
  const shape = SHAPES.find((each) => each.tool === tool) ?? SHAPES[0]!;
  const choose = (next: DesignTool) => { if (commenting) onComment(); run({ do: "tool", tool: next }); };
  return (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 z-10 flex flex-col items-center gap-2">
      {unread && <span role="alert" className="pointer-events-auto rounded-lg bg-menu px-2 py-1 text-[12px] leading-4 text-danger">{t("design.imageFailed")}</span>}
      <div data-design-toolbar role="toolbar" aria-label={t("design.tools")} className={FLOAT}>
        {design.phase === "on" && <>
          {TOOLS.map(({ tool: each, label, keys, Icon }) => <IconButton key={each} label={t(label)} keys={keys} on={tool === each} onClick={() => choose(each)}><Icon size={16} aria-hidden="true" /></IconButton>)}
          <IconButton label={t(shape.label)} keys="R" on={tool === shape.tool} onClick={() => choose(shape.tool)}><shape.Icon size={16} aria-hidden="true" /></IconButton>
          <div className="shrink-0"><SidebarPopoverMenu ariaLabel={t("design.tool.shapes")} triggerClassName={cn(ICON, "w-4")} triggerTitle={t("design.tool.shapes")}
            items={SHAPES.map(({ tool: each, label, Icon }) => ({ key: each, label: t(label), icon: <Icon size={16} aria-hidden="true" />, onSelect: () => choose(each) }))}
            renderTrigger={() => <ChevronDown size={12} aria-hidden="true" />} /></div>
          <IconButton label={t("design.tool.image")} onClick={() => picker.current?.click()}><ImageIcon size={16} aria-hidden="true" /></IconButton>
          <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" aria-label={t("design.tool.image")}
            onChange={(event) => { void pick(event.target.files?.[0]); event.target.value = ""; }} />
          <IconButton label={t("design.tool.guides")} keys="Shift G" on={state?.guides ?? false} onClick={() => run({ do: "guides" })}><LayoutGrid size={16} aria-hidden="true" /></IconButton>
          {GAP}
          <IconButton label={t("design.undo")} disabled={!state?.undo} onClick={() => run({ do: "undo" })}><Undo2 size={16} aria-hidden="true" /></IconButton>
          <IconButton label={t("design.redo")} disabled={!state?.redo} onClick={() => run({ do: "redo" })}><Redo2 size={16} aria-hidden="true" /></IconButton>
          {GAP}
        </>}
        <IconButton label={t("design.comment")} keys="C" on={commenting} onClick={onComment}><MessageCircle size={16} aria-hidden="true" /></IconButton>
        <button type="button" data-design-ask onClick={onAsk} className="flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-ink/[0.08] px-2.5 text-[13px] font-medium text-ink hover:bg-ink/[0.12] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus touch:h-10">
          <Sparkles size={14} aria-hidden="true" /><span className="max-w-32 truncate">{t("design.ask", { bot: botName })}</span>
        </button>
      </div>
    </div>
  );
}

export interface AskAbout {
  /** Where in the canvas it was asked; null puts the box at its foot. */
  at: { x: number; y: number } | null;
  parts: PointedPart[];
}

const BOX = { width: 288, height: 148, edge: 12 };

/** A few words about a part of the canvas, sent to the bot at once or kept for the next message. */
export function AskBox({ about, botName, room, onSend, onKeep, onClose }: { about: AskAbout; botName: string; room: { width: number; height: number }; onSend(text: string): void; onKeep?(text: string): void; onClose(): void }) {
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const { at, parts } = about;
  const name = parts.length > 1 ? t("design.askParts", { count: parts.length }) : parts[0] ? `“${Array.from(parts[0].text || parts[0].tag).slice(0, POINT_LIMITS.label).join("")}”` : t("design.askWhole");
  const send = () => { if (text.trim()) onSend(text.trim()); };
  const style = at ? {
    left: Math.max(BOX.edge, Math.min(room.width - BOX.width - BOX.edge, at.x + 8)), top: Math.max(BOX.edge, Math.min(room.height - BOX.height - BOX.edge, at.y + 8)),
  } : { left: Math.max(BOX.edge, (room.width - BOX.width) / 2), bottom: 60 };
  return (
    <div data-design-askbox role="dialog" aria-label={t("design.askAbout", { bot: botName, name })} style={{ ...style, width: BOX.width }} className="popover-surface absolute z-20 flex flex-col gap-2 rounded-xl p-3"
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
      <div className="flex items-start gap-2 text-[12px] leading-4 text-ink-tertiary">
        <span dir="auto" className="min-w-0 flex-1 truncate" title={name}>{t("design.askAbout", { bot: botName, name })}</span>
        <button type="button" aria-label={t("common.close")} onClick={onClose} className="-m-1 flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-ink/[0.06] touch:size-10"><X size={14} aria-hidden="true" /></button>
      </div>
      <textarea ref={field} dir="auto" rows={2} aria-label={t("design.askField")} placeholder={t("design.askField")} value={text} maxLength={onKeep ? POINT_LIMITS.note : 4_000} onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); } }}
        className="w-full resize-none rounded-lg border border-hairline/40 bg-inset px-2 py-1.5 text-[13px] leading-[18px] text-ink outline-none focus:border-accent/60" />
      <div className="flex items-center justify-end gap-1.5">
        {onKeep && <button type="button" className={cn(ASK_CHIP, ASK_CHIP_IDLE)} onClick={() => onKeep(text.trim())}>{t("design.askKeep")}</button>}
        <button type="button" className={ASK_PRIMARY_BUTTON} disabled={!text.trim()} onClick={send}>{t("design.askSend")}</button>
      </div>
    </div>
  );
}

/** The designs one at a time, in a frame of their own: whatever is clicked or filled in there leaves the canvas alone. */
export function PagePlayer({ doc: given, board, botId, threadId, title, onClose, onDraft }: { doc: AppDocument; board: number; botId: string; threadId: string; title: string; onClose(): void; onDraft?(text: string): void }) {
  const handle = useRef<AppFrameHandle | null>(null);
  const shell = useRef<HTMLDivElement>(null);
  const [whole, setWhole] = useState(false);
  // A fresh copy of the document is a fresh frame, with nothing clicked or filled in.
  const [doc, setDoc] = useState(given);
  const canvas = usePageCanvas(handle, doc, { play: board, onAsk: (ask) => { if (ask.what === "close") onClose(); } });
  const { state } = canvas;
  const at = state?.play?.board ?? board;
  useEffect(() => { shell.current?.focus(); }, []);
  const onKey = (event: React.KeyboardEvent) => {
    const run = { ArrowRight: () => canvas.play("next"), ArrowLeft: () => canvas.play("previous"), Escape: onClose }[event.key];
    if (!run) return;
    event.preventDefault();
    event.stopPropagation();
    run();
  };
  return (
    <div ref={shell} tabIndex={-1} data-design-player role="dialog" aria-label={t("design.player", { title })} onKeyDown={onKey} style={{ outline: "none" }} className={cn("flex flex-col bg-app", whole ? "fixed inset-0 z-50" : "absolute inset-0 z-30")}>
      <div className="min-h-0 flex-1"><AppFrame doc={doc} botId={botId} threadId={threadId} title={title} height={600} handle={handle} fill
        onHeight={() => {}} onProblem={() => {}} onTeardownRequested={onClose} {...(onDraft ? { onDraft } : {})} /></div>
      <div className="flex shrink-0 items-center justify-center gap-1 border-t border-hairline/40 bg-panel px-3 py-2">
        <IconButton label={t("design.playerBack")} disabled={!state?.play?.back} onClick={() => canvas.play("back")}><ArrowLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" /></IconButton>
        <IconButton label={t("design.playerRestart")} onClick={() => setDoc({ ...given })}><RotateCcw size={16} aria-hidden="true" /></IconButton>
        <IconButton label={t("design.playerPrevious")} disabled={at <= 0} onClick={() => canvas.play("previous")}><ChevronLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" /></IconButton>
        <div role="status" data-design-playing className="flex w-56 min-w-0 items-baseline justify-center gap-2 text-[13px] leading-[18px]">
          <bdi dir="auto" className="truncate font-medium text-ink">{state?.boards[at]?.name}</bdi>
          {state && <span className="shrink-0 tabular-nums text-ink-tertiary">{t("design.playerAt", { index: at + 1, count: state.artboards })}</span>}
        </div>
        <IconButton label={t("design.playerNext")} disabled={!state || at >= state.artboards - 1} onClick={() => canvas.play("next")}><ChevronRight size={16} aria-hidden="true" className="rtl:-scale-x-100" /></IconButton>
        <IconButton label={t(whole ? "chat.preview.exitFullScreen" : "chat.preview.fullScreen")} onClick={() => setWhole(!whole)}>{whole ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}</IconButton>
        <IconButton label={t("design.playerClose")} onClick={onClose}><X size={16} aria-hidden="true" /></IconButton>
      </div>
    </div>
  );
}

const TRIGGER = "flex h-7 max-w-40 items-center gap-1 rounded-md px-2 text-[13px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus touch:h-10";
const chevron = (label: ReactNode) => <><span className="truncate tabular-nums">{label}</span><ChevronDown size={12} aria-hidden="true" className="shrink-0" /></>;

/** The canvas's own pages. With one page, only its editor sees the menu: that is where a second comes from. */
export function CanvasPages({ canvas, design, turnTo }: { canvas: CanvasState; design: PageDesign; turnTo(page: number): void }) {
  const editing = design.phase === "on";
  if (canvas.pages.length < 2 && !editing) return null;
  const names = (canvas.pages.length ? canvas.pages : [""]).map((name, index) => name || t("design.page", { number: index + 1 }));
  return (
    <SidebarPopoverMenu ariaLabel={t("design.pages")} placement="below" triggerClassName={TRIGGER} triggerTitle={t("design.pages")} renderTrigger={() => chevron(names[canvas.page])}
      items={[
        ...names.map((name, index) => ({ key: String(index), label: name, checked: index === canvas.page, active: index === canvas.page, onSelect: () => turnTo(index) })),
        ...(editing ? [{ key: "new", label: t("design.pageNew"), icon: <Plus size={16} aria-hidden="true" />, separatorBefore: true, onSelect: () => design.run({ do: "newPage" }) }] : []),
        ...(editing && names.length > 1 ? [{ key: "delete", label: t("design.pageDelete"), icon: <Trash2 size={16} aria-hidden="true" />, onSelect: () => design.run({ do: "removePage" }) }] : []),
      ]} />
  );
}

/** The other pages of this chat, oldest first, from the page that is open. */
export function ChatPages({ botId, threadId, appId }: { botId: string; threadId: string; appId: string }) {
  const dispatch = useStoreDispatch();
  const listed = useStoreSelector((state) => {
    const bot = state?.bots?.find((each) => each.id === botId);
    return JSON.stringify(bot?.threadId === threadId ? bot.messages.flatMap((message) => (message.kind === "app" && message.app?.source === "html" && message.app.doc ? [[message.id, message.app.title]] : [])) : []);
  });
  const pages = useMemo(() => JSON.parse(listed) as Array<[id: string, title: string]>, [listed]);
  const at = pages.findIndex(([id]) => id === appId);
  if (pages.length < 2 || at < 0) return null;
  const open = (index: number) => {
    const [id] = pages[index]!;
    askForPage(threadId, id);
    dispatch({ type: "focusMessage", threadId, messageId: id });
  };
  return (
    <div data-chat-pages className="flex shrink-0 items-center">
      <SidebarPopoverMenu ariaLabel={t("design.artifacts")} placement="below" align="end" triggerClassName={TRIGGER} triggerTitle={t("design.artifacts")} renderTrigger={() => chevron(t("design.artifactAt", { index: at + 1, count: pages.length }))}
        items={pages.map(([id, title], index) => ({ key: id, label: title, checked: index === at, active: index === at, onSelect: () => { if (index !== at) open(index); } }))} />
      <IconButton label={t("design.artifactPrevious")} disabled={at === 0} onClick={() => open(at - 1)}><ChevronLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" /></IconButton>
      <IconButton label={t("design.artifactNext")} disabled={at === pages.length - 1} onClick={() => open(at + 1)}><ChevronRight size={16} aria-hidden="true" className="rtl:-scale-x-100" /></IconButton>
    </div>
  );
}

/** An artboard's own export menu, where its button was pressed. */
export function BoardExportMenu({ at, name, onPick, onClose }: { at: { x: number; y: number }; name: string; onPick(kind: ExportKind): void; onClose(): void }) {
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => { holder.current?.querySelector("button")?.click(); }, []);
  return (
    <div ref={holder} className="absolute z-20" style={{ left: at.x, top: at.y }}>
      <SidebarPopoverMenu ariaLabel={t("design.exportMenu", { name })} placement="below" triggerClassName="size-px opacity-0" triggerLabel={t("design.exportMenu", { name })}
        onOpenChange={(open) => { if (!open) onClose(); }} items={exportItems(onPick)} renderTrigger={() => null} />
    </div>
  );
}

/** Saves designs as files on this device. */
export function useDesignExport(design: PageDesign, title: string, save: (file: File) => Promise<void>): { busy: boolean; failed: boolean; run(kind: ExportKind, board: number): Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const files = async (kind: ExportKind, index: number): Promise<File> => {
    const boards = await design.boards();
    const name = boards[index]?.name || t("design.kind.artboard");
    if (kind === "html") return new File([oneBoard(await design.html(), index)], designFileName(name, "html"), { type: "text/html" });
    const fontCss = await design.read({ what: "fonts" }).then((fonts) => fontRules(fonts)).catch(() => "");
    const picture = (board: number, type: "image/png" | "image/jpeg") => design.read({ what: "picture", board, type, ...(fontCss ? { fontCss } : {}) });
    const bytes = (url: string) => Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (char) => char.charCodeAt(0));
    if (kind === "png") return new File([bytes((await picture(index, "image/png")).url)], designFileName(name, "png"), { type: "image/png" });
    const picks = kind === "pdf" ? [index] : boards.map((_, each) => each);
    if (kind === "allPng") {
      const pictures: Array<{ name: string; data: Uint8Array }> = [];
      for (const each of picks) pictures.push({ name: designFileName(boards[each]!.name, "png"), data: bytes((await picture(each, "image/png")).url) });
      return new File([zipOf(pictures)], designFileName(title, "zip"), { type: "application/zip" });
    }
    const pictures: PdfPicture[] = [];
    for (const each of picks) pictures.push(await picture(each, "image/jpeg"));
    return new File([picturesPdf(pictures)], designFileName(kind === "pdf" ? name : title, "pdf"), { type: "application/pdf" });
  };
  const run = async (kind: ExportKind, index: number) => {
    setBusy(true);
    setFailed(false);
    try { await save(await files(kind, index)); } catch { setFailed(true); } finally { setBusy(false); }
  };
  return { busy, failed, run };
}

