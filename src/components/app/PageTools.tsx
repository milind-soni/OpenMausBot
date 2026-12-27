// A bot's page in the chat, artifact-style: its version stepper, Point, Share, Open in new tab and Full screen.
import { cloudEntry } from "@/lib/cloud-entry";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { createContext, useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, Copy, Crosshair, Download, Globe, Loader2, Lock, Maximize2, Minus, Pin, PinOff, Plus, Share2, Trash2, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { usePageOpener } from "@/lib/page-open";
import { serverErrorText } from "@/lib/server-error";
import { addPointedChip, usePointedChips } from "@/lib/pointed-chips";
import { browserPicksFor } from "@/lib/browser-picks";
import { latestWebPanels, setWebPanels, useWebPanels } from "@/lib/web-panel-preferences";
import { findPinnedPage, MAX_WEB_PANELS, togglePinnedPage, type PinnedChatPage } from "@/lib/web-panels";
import type { AppDocument, AppPayload } from "../../../shared/app";
import { marksMessage, POINT_LIMITS, pointMessage, readPointEvent, type PointedPart, type PointMark, type PointSelectionState } from "../../../shared/app-frame/point";
import { CANVAS_LIMITS, type CanvasAsk, type CanvasZoom } from "../../../shared/app-frame/canvas";
import { designChipText, type DesignBoard } from "../../../shared/app-frame/design";
import type { PublishedPageCard, PublishedPageVisibility } from "../../../shared/published-page";
import { canonicalDownloadFilename } from "../AttachmentPreview";
import { appDownloadPath, publishAppPage, unpublishPage } from "./app-api";
import { AppFrame, type AppFrameHandle } from "./AppFrame";
import type { AppSelection } from "./app-frame-host";
import { usePageCanvas } from "./page-canvas";
import { savingWords, usePageDesign } from "./page-design";
import { DesignActions, DesignPanel } from "./PageDesign";
import { AskBox, BoardExportMenu, CanvasPages, CanvasTools, ChatPages, PagePlayer, useDesignExport, type AskAbout } from "./PageCanvas";
import { randomUuid } from "@/lib/random-uuid";
import { ASK_CHIP, ASK_CHIP_IDLE, ASK_CHIP_PICKED, ASK_PRIMARY_BUTTON } from "../AskCard";
import { serverFetch } from "@/lib/relay-server";
import { SaveAsAppButton, type useSaveAsApp } from "./SaveAsApp";

/** A page starts at this height in the chat and grows to its content up to the cap, then scrolls inside. */
export const PAGE_HEIGHT = { start: 520, cap: 560 } as const;
const FLASH_MS = 2_500;
const TOOL =
  "flex size-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-40";

/** The oldest version a row's page still keeps, and its current one. */
export function pageVersions(app: AppPayload): { first: number; last: number } {
  const last = app.rev ?? 0;
  return { first: Math.max(0, last - (app.history?.length ?? 0)), last };
}

/** Which version the card shows (null: the newest), and the "Updated" flash when show_html replaces it. */
export function usePageVersion(app: AppPayload): { rev: number; first: number; last: number; latest: boolean; flash: boolean; show(rev: number | null): void } {
  const { first, last } = pageVersions(app);
  const [viewing, setViewing] = useState<number | null>(null);
  const [flash, setFlash] = useState(false);
  const seen = useRef(last);
  useEffect(() => {
    const grew = last > seen.current;
    seen.current = last;
    if (!grew) return undefined;
    setViewing(null);
    setFlash(true);
    const timer = setTimeout(() => setFlash(false), FLASH_MS);
    return () => clearTimeout(timer);
  }, [last]);
  const rev = viewing === null ? last : Math.min(last, Math.max(first, viewing));
  return { rev, first, last, latest: rev === last, flash, show: (next) => setViewing(next === null || next >= last ? null : next) };
}

type Share =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "refused"; text: string; card?: PublishedPageCard }
  | { kind: "unpublishing" }
  | { kind: "unpublish-failed" };

/** The page's link, as the row's published card says (publish_page's, or this card's own Share), who may open it, and
 * Share and Unpublish. The server patches the card, so every window sees the same link. */
export function usePageShare(threadId: string, messageId: string, published: PublishedPageCard | undefined) {
  const [share, setShare] = useState<Share>({ kind: "idle" });
  const [again, setAgain] = useState(false);
  const [visibility, setVisibility] = useState<PublishedPageVisibility>(published?.visibility ?? "public");
  useEffect(() => { setVisibility(published?.visibility ?? "public"); }, [published?.visibility]);
  const live = published?.state === "live" && published.url ? published : null;
  const run = async (rev: number, next: PublishedPageVisibility = visibility) => {
    const sameLink = next === (published?.visibility ?? "public");
    setShare({ kind: "busy" });
    const outcome = await publishAppPage(threadId, messageId, rev, next);
    // A visibility switch publishes to a new link: "updated at the same link" would be false.
    setAgain(Boolean(live) && outcome.ok && sameLink);
    if (outcome.ok) {
      setVisibility(next);
      setShare({ kind: "idle" });
    } else setShare({ kind: "refused", text: outcome.card?.message ?? outcome.error, ...(outcome.card ? { card: outcome.card } : {}) });
  };
  const unpublish = async () => {
    if (!live?.pageId) return;
    setShare({ kind: "unpublishing" });
    setShare(await unpublishPage(live.pageId) ? { kind: "idle" } : { kind: "unpublish-failed" });
    setAgain(false);
  };
  const toggleVisibility = () => setVisibility((current) => (current === "owner" ? "public" : "owner"));
  return { share, url: live?.url, visibility, again, unpublished: published?.state === "unpublished", run, unpublish, toggleVisibility };
}

/** On a phone the OS share sheet (Save to Files, Share); elsewhere a download, which Electron turns into its save dialog. */
export async function saveToDevice(file: File): Promise<void> {
  if (window.matchMedia?.("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name !== "AbortError") throw error;
    }
    return;
  }
  // Security: octet-stream, so a browser that ignores download never renders the bot's HTML as the app's own page.
  const url = URL.createObjectURL(new Blob([file], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Chromium may consume the Blob after the click task.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** The page's version as one .html file on this device. */
export function usePageSave(threadId: string, messageId: string, title: string) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const run = async (rev: number) => {
    setBusy(true);
    setReason("");
    try {
      const response = await serverFetch(appDownloadPath(threadId, messageId, rev));
      if (!response.ok) throw new Error(serverErrorText(await response.json().catch(() => null), t("chat.preview.saveFailed")));
      const name = canonicalDownloadFilename({ contentDisposition: response.headers.get("content-disposition"), fallback: `${title}.html` });
      await saveToDevice(new File([await response.blob()], name, { type: "text/html" }));
    } catch (error) {
      setReason(error instanceof Error && error.message ? error.message : t("chat.preview.saveFailed"));
    } finally {
      setBusy(false);
    }
  };
  return { busy, reason, run };
}

/** Point mode on whichever frame shows the page. Security: a pick counts only from that frame's own window and only
 * while the person has Point on, so a page cannot fill the composer by itself. Point stays on after a pick so several
 * parts can be marked in one pass; once it ends after any pick, `picked` runs and the composer takes focus. */
export function usePagePoint(args: { frame(): HTMLIFrameElement | null | undefined; view?: string; frameKey?: string; ready: boolean; threadId: string; appId: string; rev: number; title: string; picked(): void }) {
  const [pointing, setPointing] = useState(false);
  const [selection, setSelection] = useState<PointSelectionState>("none");
  const on = useRef(false);
  on.current = pointing;
  const pickedAny = useRef(false);
  /** Set by an open canvas: a pick goes there, with where it was made, rather than straight to the message box. */
  const take = useRef<((part: PointedPart, at: { x: number; y: number } | undefined) => void) | null>(null);
  const latest = useRef(args);
  latest.current = args;
  const say = useCallback((next: boolean) => latest.current.frame()?.contentWindow?.postMessage(pointMessage(next), "*"), []);
  const set = useCallback((next: boolean) => {
    on.current = next;
    setPointing(next);
    setSelection("none");
    say(next);
    if (next || !pickedAny.current) return;
    pickedAny.current = false;
    latest.current.picked();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-tour=\"composer\"] textarea")?.focus());
  }, [say]);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!on.current) return;
      const heard = readPointEvent(event, latest.current.frame()?.contentWindow ?? null);
      if (!heard) return;
      if (heard.kind === "ended") return set(false);
      const { threadId, appId, rev, title, ready } = latest.current;
      if (!ready) return;
      if (heard.kind === "selection") return setSelection(heard.state);
      if (take.current) return take.current(heard.part, heard.at);
      if (addPointedChip(threadId, { appId, rev, title, ...heard.part }, POINT_LIMITS.perMessage - browserPicksFor(threadId).length)) pickedAny.current = true;
      else set(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && on.current) set(false);
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKey);
    };
  }, [set]);
  // An empty selector preserves the numbering for chips from other pages and versions.
  const chips = usePointedChips(args.threadId);
  const marks = JSON.stringify(args.ready ? chips.map((chip): PointMark => {
    if (chip.appId !== args.appId || chip.rev !== args.rev) return "";
    return chip.range ? { selector: chip.selector, range: chip.range } : chip.selector;
  }) : []);
  useEffect(() => setSelection("none"), [args.view, args.frameKey, args.ready]);
  useEffect(() => {
    const iframe = latest.current.frame();
    const send = () => iframe?.contentWindow?.postMessage(marksMessage(JSON.parse(marks) as PointMark[]), "*");
    send();
    // A new frame (full screen, a reload) starts with Point off: once its page has loaded it gets the Point state, then
    // the outlines again; `frameKey` changes with each frame.
    const loaded = () => {
      setSelection("none");
      say(on.current);
      send();
    };
    iframe?.addEventListener("load", loaded);
    return () => iframe?.removeEventListener("load", loaded);
  }, [marks, pointing, args.view, args.frameKey, say]);
  return {
    take, pointing, selection: args.ready ? selection : "none" as const,
    toggle: () => set(!on.current), stop: () => { if (on.current) set(false); },
  };
}

/** Pin to sidebar: the page joins the sidebar's pinned panels, which show in Advanced mode, so the button does too. */
export function usePagePin(page: PinnedChatPage, title: string) {
  const advanced = useAdvancedMode();
  const panels = useWebPanels();
  const pinned = Boolean(findPinnedPage(panels, page));
  return { show: advanced, pinned, full: !pinned && panels.length >= MAX_WEB_PANELS, toggle: () => {
    // Base the edit on the stored list, not this render's: another window may have pinned or unpinned since.
    const latest = latestWebPanels();
    if (Boolean(findPinnedPage(latest, page)) === pinned) setWebPanels(togglePinnedPage(latest, page, title));
  } };
}

export interface PageToolsProps {
  version: ReturnType<typeof usePageVersion>;
  point: ReturnType<typeof usePagePoint>;
  share: ReturnType<typeof usePageShare>;
  save: ReturnType<typeof usePageSave>;
  ready: boolean;
  /** pane: the page opens in the chat's page pane, beside a usable message box, instead of covering the window. */
  fullScreen: { open: boolean; toggle(): void; pane?: boolean };
  /** Shown in a room: the page acts for nobody, so no Share; Point sends the pick to the bot that made the page. */
  room?: boolean;
  pin?: ReturnType<typeof usePagePin>;
  saveApp?: ReturnType<typeof useSaveAsApp>;
}

/** The card's toolbar: ‹ v2 › and Updated on the left; Point, Share, Open in new tab and Full screen on the right. */
export function PageToolbar({ version, point, share, save, ready, fullScreen, room, pin, saveApp, canvas, className }: PageToolsProps & { /** An open canvas has a comment tool of its own. */ canvas?: boolean; className?: string }) {
  const openPage = usePageOpener();
  const label = version.latest ? t("chat.preview.version", { n: version.rev + 1 }) : t("chat.preview.versionOf", { n: version.rev + 1, count: version.last + 1 });
  const busy = share.share.kind === "busy", owner = share.visibility === "owner";
  return (
    <div data-page-tools className={cn("flex flex-wrap items-center gap-x-1.5 gap-y-2", className)}>
      <div className="flex items-center gap-0.5 text-[13px] text-ink-secondary">
        <button type="button" className={TOOL} aria-label={t("chat.preview.older")} title={t("chat.preview.older")} disabled={version.rev <= version.first}
          onClick={() => version.show(version.rev - 1)}><ChevronLeft size={15} /></button>
        <span data-page-version className="min-w-6 text-center tabular-nums">{label}</span>
        <button type="button" className={TOOL} aria-label={t("chat.preview.newer")} title={t("chat.preview.newer")} disabled={version.latest}
          onClick={() => version.show(version.rev + 1)}><ChevronRight size={15} /></button>
        {!version.latest && <button type="button" className="ms-1 rounded px-1 text-accent-text hover:underline" onClick={() => version.show(null)}>{t("chat.preview.latest")}</button>}
        {version.flash && <span role="status" data-page-updated className="ms-1 rounded-full bg-accent/15 px-2 py-px font-medium text-accent-text">{t("chat.preview.updated")}</span>}
      </div>
      <div className="ms-auto flex flex-wrap items-center gap-1">
        {!canvas && <button type="button" aria-pressed={point.pointing} onClick={point.toggle} disabled={!ready} title={t("chat.preview.pointHint")}
          className={cn(ASK_CHIP, point.pointing ? ASK_CHIP_PICKED : ASK_CHIP_IDLE)}>
          <Crosshair size={14} />{t("chat.preview.point")}
        </button>}
        {!room && <>
          {!share.url && (
            <button type="button" data-page-visibility aria-pressed={owner} onClick={share.toggleVisibility} disabled={busy}
              title={t(owner ? "chat.page.makePublicHint" : "chat.page.makeOwnerHint")} className={cn(ASK_CHIP, owner ? ASK_CHIP_PICKED : ASK_CHIP_IDLE)}>
              {owner ? <Lock size={14} /> : <Globe size={14} />}{t(owner ? "chat.page.ownerOnly" : "chat.page.anyoneLink")}
            </button>
          )}
          <button type="button" onClick={() => void share.run(version.rev)} disabled={busy} className={cn(ASK_CHIP, ASK_CHIP_IDLE)}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Share2 size={14} />}{t("chat.preview.share")}
          </button>
          {saveApp && <SaveAsAppButton app={saveApp} />}
          {pin?.show && (
            <button type="button" data-page-pin aria-pressed={pin.pinned} onClick={pin.toggle} disabled={pin.full}
              title={pin.full ? t("chat.preview.pinFull", { max: MAX_WEB_PANELS }) : t(pin.pinned ? "chat.preview.unpinHint" : "chat.preview.pinHint")}
              className={cn(ASK_CHIP, pin.pinned ? ASK_CHIP_PICKED : ASK_CHIP_IDLE)}>
              {pin.pinned ? <PinOff size={14} /> : <Pin size={14} />}{t(pin.pinned ? "chat.preview.unpin" : "chat.preview.pin")}
            </button>
          )}
        </>}
        <button type="button" className={TOOL} disabled={save.busy} onClick={() => void save.run(version.rev)}
          aria-label={t("chat.preview.save")} title={t("chat.preview.save")}>
          {save.busy ? <Loader2 size={15} className="animate-spin" /> : <Download size={15} />}
        </button>
        <button type="button" className={TOOL} disabled={!share.url} onClick={() => share.url && openPage(share.url)}
          aria-label={t("chat.preview.openTab")} title={share.url ? t("chat.preview.openTab") : t("chat.preview.openTabNeedsLink")}>
          <ArrowUpRight size={15} />
        </button>
        <button type="button" className={TOOL} onClick={fullScreen.toggle} aria-pressed={fullScreen.open}
          aria-label={fullScreenLabel(fullScreen)} title={fullScreenLabel(fullScreen)}>
          {fullScreen.open ? <X size={16} /> : <Maximize2 size={14} />}
        </button>
      </div>
      {saveApp?.failed && <p role="alert" data-page-save-app-failed className="basis-full text-end text-xs text-danger">{t("localApps.page.saveFailed")}</p>}
      {!room && pin?.show && pin.full && <p data-page-pin-full className="basis-full text-end text-xs text-ink-secondary">{t("chat.preview.pinFull", { max: MAX_WEB_PANELS })}</p>}
    </div>
  );
}

/** Under the toolbar: the public link with Copy, Update link and Unpublish once shared, or why sharing failed; the Point
 * hint. */
export function PageNotes({ version, point, share, save, room, className }: Pick<PageToolsProps, "version" | "point" | "share" | "save" | "room"> & { className?: string }) {
  const openPage = usePageOpener();
  const dispatch = useStoreDispatch();
  const { state: copied, copy } = useCopyFeedback(share.url ?? "");
  const state = share.share, owner = share.visibility === "owner";
  const rows: ReactNode[] = [];
  if (share.url) {
    rows.push(
      <div key="link" data-page-link className="flex min-w-0 flex-wrap items-center gap-2 rounded-2xl bg-inset px-3 py-2 text-[13px]">
        {owner ? <Lock size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" /> : <Globe size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />}
        <span className="shrink-0 font-medium text-ink">{share.again ? t("chat.preview.updatedLink") : t(owner ? "chat.page.ownerPublished" : "chat.preview.published")}</span>
        <a href={share.url} dir="ltr" onClick={(event) => { event.preventDefault(); openPage(share.url!); }}
          className="min-w-0 flex-1 truncate text-accent-text hover:underline">{share.url}</a>
        <button type="button" onClick={copy} className={cn(ASK_CHIP, ASK_CHIP_IDLE)}>
          {copied === "copied" ? <Check size={14} /> : <Copy size={14} />}{t(copied === "copied" ? "chat.page.copied" : "chat.page.copyLink")}
        </button>
        {!room && (
          <button type="button" data-page-visibility aria-pressed={owner} disabled={state.kind === "busy"}
            title={t(owner ? "chat.page.makePublicHint" : "chat.page.makeOwnerHint")}
            onClick={() => void share.run(version.rev, owner ? "public" : "owner")} className={cn(ASK_CHIP, owner ? ASK_CHIP_PICKED : ASK_CHIP_IDLE)}>
            {owner ? <Lock size={14} /> : <Globe size={14} />}{t(owner ? "chat.page.ownerOnly" : "chat.page.anyoneLink")}
          </button>
        )}
        {!room && (
          <button type="button" onClick={() => void share.run(version.rev)} disabled={state.kind === "busy"} className={cn(ASK_CHIP, ASK_CHIP_IDLE)}>
            {t("chat.preview.republish")}
          </button>
        )}
        <button type="button" onClick={() => void share.unpublish()} disabled={state.kind === "unpublishing"} className={cn(ASK_CHIP, ASK_CHIP_IDLE)}>
          {state.kind === "unpublishing" ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}{t("chat.page.unpublish")}
        </button>
      </div>,
    );
  }
  if (share.unpublished && !share.url) rows.push(<p key="gone" className="px-1 text-[13px] text-ink-secondary">{t("chat.page.unpublished")}</p>);
  if (state.kind === "unpublish-failed") rows.push(<p key="stuck" role="alert" className="px-1 text-[13px] text-danger">{t("chat.page.unpublishFailed")}</p>);
  if (state.kind === "refused") {
    rows.push(
      <div key="refused" role="alert" className="flex items-center gap-2 rounded-2xl bg-inset px-3 py-2 text-[13px] text-ink-secondary">
        <span dir="auto" className="min-w-0 flex-1">{state.text}</span>
        {state.card?.upgrade && window.ogb?.cloudAccount && !window.ogb.remoteClient?.active && (
          <button type="button" className={ASK_PRIMARY_BUTTON} ref={cloudEntry.pages} onClick={() => dispatch({ type: "openCloudAdd", source: "app_pages" })}>{t("chat.page.morePages")}</button>
        )}
      </div>,
    );
  }
  if (save.reason) rows.push(<p key="save" role="alert" dir="auto" className="px-1 text-[13px] text-danger">{save.reason}</p>);
  if (point.pointing) rows.push(<div key="hint" role="status" className="rounded-2xl bg-accent/10 px-3 py-2 text-[13px] text-ink">{t(point.selection === "too-long" ? "chat.preview.pointSelectionTooLong" : "chat.preview.pointSelectionHint")}</div>);
  return rows.length ? <div className={cn("flex flex-col gap-2", className)}>{rows}</div> : null;
}

/** The page over the whole chat. Esc stops Point first, then closes. */
function fullScreenLabel({ open, pane }: PageToolsProps["fullScreen"]): string {
  if (pane) return open ? t("chat.preview.closePage") : t("chat.preview.openPage");
  return open ? t("chat.preview.exitFullScreen") : t("chat.preview.fullScreen");
}

/** The chat's page pane: the messages area, above the transcript and below the message box. null outside a bot chat. */
export const PagePaneContext = createContext<HTMLElement | null>(null);

/** How tall the preview on a page's compact card is, at most. */
export const PAGE_PREVIEW_HEIGHT = 296;

function typing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
}

function CanvasZoomControls({ zoom, onZoom }: { zoom: number; onZoom(to: CanvasZoom): void }) {
  const fit = t("media.zoomReset", { zoom });
  return (
    <div data-page-canvas className="flex shrink-0 items-center gap-0.5 text-[13px] text-ink-secondary">
      <button type="button" className={TOOL} disabled={zoom <= CANVAS_LIMITS.minZoom} onClick={() => onZoom("out")}
        aria-label={t("canvas.zoomOut")} title={t("canvas.zoomOut")}><Minus size={16} aria-hidden="true" /></button>
      <button type="button" className={cn(TOOL, "w-12 tabular-nums")} onClick={() => onZoom("fit")} aria-label={fit} title={fit}>{zoom}%</button>
      <button type="button" className={TOOL} disabled={zoom >= CANVAS_LIMITS.maxZoom} onClick={() => onZoom("in")}
        aria-label={t("canvas.zoomIn")} title={t("canvas.zoomIn")}><Plus size={16} aria-hidden="true" /></button>
    </div>
  );
}

export function PageFullScreen(props: PageToolsProps & {
  title: string;
  doc: AppDocument;
  botId: string;
  threadId: string;
  handle: MutableRefObject<AppFrameHandle | null>;
  close(): void;
  /** Open in this pane, leaving the message box usable, rather than over the whole window. */
  pane?: HTMLElement | null;
  /** Text the person selected in the page, to cite it. */
  onSelection?(selection: AppSelection | null): void;
  onDraft?(text: string): void;
  /** Whether the person may change this page and send its bot messages. */
  canEdit?: boolean;
  /** Given the way to close that saves the person's edits first, for whatever else can close the page. */
  closer?: MutableRefObject<(() => void) | null>;
}) {
  const { point, pane, threadId, title, botId } = props;
  const leave = props.close;
  const dispatch = useStoreDispatch();
  const botName = useStoreSelector((state) => state?.bots?.find((each) => each.id === botId)?.name) ?? "";
  const design = usePageDesign({ handle: props.handle, doc: props.doc, threadId, ended: () => close() });
  const [player, setPlayer] = useState<{ doc: AppDocument; board: number } | null>(null);
  const [asking, setAsking] = useState<AskAbout | null>(null);
  const [exportAt, setExportAt] = useState<CanvasAsk | null>(null);
  const [panel, setPanel] = useState(() => (pane?.parentElement?.clientWidth ?? window.innerWidth) >= 760);
  const canWrite = Boolean(props.canEdit && !props.room && props.onDraft);
  const canEdit = canWrite && props.version.latest;
  const { finish, start, phase, saving } = design;
  const play = (board: number) => { point.stop(); void design.snapshot().then((doc) => setPlayer({ doc, board })).catch(() => {}); };
  const canvas = usePageCanvas(props.handle, design.doc, { onAsk: (ask) => {
    if (ask.what === "play") play(ask.board);
    else if (ask.what === "export") setExportAt(ask);
    else if (ask.what === "panel") setPanel((open) => !open);
    else if (ask.what === "comment" && canWrite) point.toggle();
  } });
  const editing = phase === "on";
  const opened = Boolean(canvas.state);
  const files = useDesignExport(design, title, saveToDevice);
  // Whoever may change the page works on it straight away; there is no mode to enter.
  const waiting = canEdit && opened && phase === "off" && !design.drawn && !design.failed;
  useEffect(() => { if (waiting) void start(); }, [waiting, start]);
  const { run } = design;
  useEffect(() => { if (editing && window.matchMedia?.("(pointer: coarse)").matches) run({ do: "tool", tool: "hand" }); }, [editing, run]);
  const { take, pointing } = point;
  useEffect(() => {
    if (!opened || !canWrite) return;
    take.current = (part, at) => setAsking({ at: at ?? null, parts: [part] });
    return () => { take.current = null; };
  }, [opened, canWrite, take]);
  useEffect(() => { if (!pointing) setAsking((now) => (now?.at ? null : now)); }, [pointing]);
  const pointed = (part: PointedPart) => ({ appId: design.doc.messageId, rev: props.version.rev, ...part });
  const send = async (text: string, parts: PointedPart[]) => {
    setAsking(null);
    point.stop();
    if (!(await design.flush())) return props.onDraft?.(text);
    dispatch({ type: "send", botId, threadId, text, sendId: randomUuid(), openPage: { appId: design.doc.messageId, rev: props.version.rev }, ...(parts.length ? { pointed: parts.map(pointed) } : {}), onError: () => props.onDraft?.(text) });
  };
  const keep = (part: PointedPart, note: string) => {
    if (addPointedChip(threadId, { title, ...pointed(part), ...(note ? { note } : {}) }, POINT_LIMITS.perMessage - browserPicksFor(threadId).length)) setAsking(null);
  };
  const ask = () => {
    if (asking) return setAsking(null);
    point.stop();
    void (editing ? design.read({ what: "parts" }).then(({ parts }) => parts).catch(() => []) : Promise.resolve([])).then((parts) => setAsking({ at: null, parts }));
  };
  const stage = useRef<HTMLDivElement | null>(null);
  // Edits that could not be saved stay on screen, with the reason, rather than going with the page.
  const close = useCallback(() => void finish().then((saved) => { if (saved) leave(); }), [finish, leave]);
  const build = (board: DesignBoard) => {
    const name = designChipText(board.name) || t("design.kind.artboard");
    const added = addPointedChip(threadId, { appId: design.doc.messageId, rev: props.version.rev, title, tag: "section", role: "region", text: name, selector: `[data-artboard="${board.name.replace(/["\\]/g, "\\$&")}"]`, html: "", design: board.html },
      POINT_LIMITS.perMessage - browserPicksFor(threadId).length);
    if (added) props.onDraft?.(t("design.buildDraft", { name }));
  };
  const closer = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Beside the message box, Esc while typing belongs to the box (it clears a reply), not to the page.
      if (pane && typing(event.target)) return;
      event.preventDefault();
      if (player) setPlayer(null);
      else if (point.pointing) point.stop();
      else close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [point, close, pane, player]);
  const { closer: shut } = props;
  useEffect(() => {
    if (!shut) return;
    shut.current = close;
    return () => { shut.current = null; };
  }, [shut, close]);
  useEffect(() => { closer.current?.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus(); }, []);
  return createPortal(
    <div {...(pane ? { role: "region", "data-page-pane": props.doc.messageId } : { role: "dialog", "aria-modal": true })}
      aria-label={props.title} data-page-fullscreen={props.doc.messageId}
      className={cn(pane ? "absolute inset-x-0 top-0 z-[1] bottom-[var(--page-pane-bottom,0px)] pt-[var(--glass-top,0px)]" : "fixed inset-0 z-50",
        "flex flex-col bg-panel")}>
      <div ref={closer} className="flex flex-col gap-2 border-b border-hairline/40 px-4 pb-3 pt-3">
        <div className="flex min-h-7 flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <div className="min-w-32 flex-1 truncate text-[15px] font-semibold text-ink" title={props.title}><bdi dir="auto">{props.title}</bdi></div>
          {!props.room && <ChatPages botId={botId} threadId={threadId} appId={props.doc.messageId} />}
          {canvas.state && <>
            <CanvasPages canvas={canvas.state} design={design} turnTo={canvas.turnTo} />
            <CanvasZoomControls zoom={canvas.state.zoom} onZoom={canvas.zoom} />
            <DesignActions design={design} names={canvas.state.boards.map((board) => board.name)} canEdit={canEdit} exporting={files} panel={editing ? panel : null}
              onPlay={() => play(Math.max(0, canvas.state!.boards.findIndex((board) => board.page === canvas.state!.page)))} onPanel={() => setPanel(!panel)} onBuild={build} onExport={(kind, board) => void files.run(kind, board)} />
          </>}
        </div>
        <PageToolbar {...props} canvas={opened && canWrite} fullScreen={{ ...props.fullScreen, toggle: close }} />
        {editing && (saving.state === "failed" ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-[12px] leading-4 text-danger">
            <span dir="auto">{saving.stale ? t("design.stale", { bot: botName }) : t("design.saveFailed", { reason: saving.reason })}</span>
            <button type="button" className={cn(ASK_CHIP, ASK_CHIP_IDLE)} onClick={saving.stale ? design.release : design.retry}>{t(saving.stale ? "design.showNewer" : "design.retry")}</button>
          </div>
        ) : <span role="status" data-design-saving className="sr-only">{savingWords(saving)}</span>)}
        <PageNotes version={props.version} point={{ ...point, pointing: point.pointing && !opened }} share={props.share} save={props.save} room={props.room} />
      </div>
      <div className="@container min-h-0 flex-1"><div className="flex h-full flex-col @2xl:flex-row">
      <div ref={stage} className={cn("relative min-h-0 min-w-0 flex-1 bg-app", point.pointing && "ring-2 ring-inset ring-accent/60")}>
        <AppFrame doc={design.doc} botId={props.botId} threadId={props.threadId} title={props.title} height={600} handle={props.handle}
          onHeight={() => {}} onProblem={() => {}} onTeardownRequested={close} fill
          {...(props.onSelection && !editing ? { onSelection: props.onSelection } : {})}
          {...(props.onDraft ? { onDraft: props.onDraft } : {})} />
        {opened && canWrite && !player && <CanvasTools design={design} botName={botName} commenting={point.pointing} onComment={point.toggle} onAsk={ask} />}
        {asking && !player && <AskBox key={JSON.stringify(asking)} about={asking} botName={botName} room={{ width: stage.current?.clientWidth ?? 0, height: stage.current?.clientHeight ?? 0 }}
          onSend={(text) => void send(text, asking.parts)} {...(asking.parts.length === 1 ? { onKeep: (note: string) => keep(asking.parts[0]!, note) } : {})} onClose={() => setAsking(null)} />}
        {exportAt && <BoardExportMenu at={exportAt} name={canvas.state?.boards[exportAt.board]?.name ?? ""} onPick={(kind) => void files.run(kind, exportAt.board)} onClose={() => setExportAt(null)} />}
        {player && <PagePlayer doc={player.doc} board={player.board} botId={botId} threadId={threadId} title={title} onClose={() => setPlayer(null)} {...(props.onDraft ? { onDraft: props.onDraft } : {})} />}
      </div>
      {editing && panel && !player && <DesignPanel design={design} />}
      </div></div>
    </div>,
    pane ?? document.body,
  );
}
