import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { createPortal } from "react-dom";

import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { useAppPreview } from "@/lib/app-preview";
import { cn } from "@/lib/cn";
import { closeFilePreview, dockFilePreview, forgetFilePreviews, moveFilePreview, previewUnsaved, setBesideBlocked, setFilePreviewFull, setPreviewLeaveGuard, undockFilePreview, useFilePreview, useMediaDockable, yieldFilePreview, type FilePreview } from "@/lib/file-preview";
import { t } from "@/lib/i18n";
import { useRoomPanel } from "@/lib/room-panel";
import { useInboxPanel } from "@/state/inbox";
import { useOptionalStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useSidePanelLeave } from "./bot-panel/side-panel";
import { PANEL_MIN_WIDTH, useComputerPanelResize } from "./computer-panel-resize";
import { FilePreviewContent } from "./HtmlFilePreview";
import { abandonOpening } from "./media-pane/media-element";
import { loadedMediaPane, loadMediaPane } from "./media-pane/open-media";

/** A file from a message, beside the conversation where the Computer panel sits, so the transcript and the message box
 * stay in reach while it is open. It gives way when another panel takes that side, and when the chat changes it goes with
 * its conversation, back on screen when the person returns there. */
export function FilePreviewPanel({ threadId }: { threadId: string | undefined }) {
  const preview = useFilePreview();
  const appPreview = useAppPreview();
  const roomPanel = useRoomPanel();
  const inboxOpen = useInboxPanel().open;
  const { otherOpen, sideChat, activeView } = useStoreSelector((s) => ({
    otherOpen: s.computerOpen || s.settingsOpen || s.inspectorOpen || s.activityOpen || s.notificationsOpen,
    sideChat: Boolean(s.forkPanel),
    activeView: s.activeView,
  }), sameFields);
  // Every other panel on the chat's right side (the same list closeSidePanels clears when this pane opens).
  const otherPanel = otherOpen || inboxOpen || sideChat || appPreview !== null || roomPanel !== null;
  // Every Beside button reads whether the side chat holds the chat's side (file-preview.ts useMediaDockable).
  useEffect(() => { setBesideBlocked(sideChat); return () => setBesideBlocked(false); }, [sideChat]);
  const hadOtherPanel = useRef(otherPanel);
  useEffect(() => {
    if (otherPanel && !hadOtherPanel.current) yieldFilePreview();
    hadOtherPanel.current = otherPanel;
  }, [otherPanel]);
  const dockable = useMediaDockable();
  // A pane beside the chat on a window that no longer fits it goes to full view (the same answer the Beside buttons use).
  useEffect(() => { if (!dockable && preview?.media && preview.docked !== false) undockFilePreview(); }, [dockable, preview]);
  const shownThread = useRef(threadId);
  useEffect(() => {
    if (shownThread.current === threadId) return;
    // Moved only once it really moves: kept work the person chose to keep stays filed under its own conversation.
    moveFilePreview(shownThread.current, threadId, !hadOtherPanel.current, () => { shownThread.current = threadId; });
  }, [threadId]);
  useEffect(() => forgetFilePreviews, []);
  const store = useOptionalStoreRef();
  if (!preview) return null;
  // Another view: nothing shows, but media holding unsaved work stays mounted (hidden) until the person comes back.
  const away = activeView !== "chat";
  if (away && !(preview.media && previewUnsaved())) return null;
  const key = `${preview.message.threadId}:${preview.message.messageId}:${preview.path}`;
  if (preview.media) return <MediaPreview key={key} preview={preview} away={away} docked={preview.docked !== false && !otherPanel} canDock={Boolean(preview.besideOk && dockable && store)} dock={() => { if (store) dockFilePreview(store.dispatch); }} />;
  if (otherPanel) return null;
  return <FilePane key={key} preview={preview} />;
}

/** Media keeps one tab mounted whether or not the pane beside the chat is there: opened straight into full view it has
 * no pane (the chat never reflows behind it); Show beside then adds the pane and the same tab moves its stage into it, so
 * the picture it was on, a playing clip and any draft carry over, and the full view's fade out runs to the end. */
function MediaPreview({ preview, docked, canDock, dock, away }: { preview: FilePreview; docked: boolean; canDock: boolean; dock: () => void; away: boolean }) {
  const [slots, setSlots] = useState<{ header: HTMLElement | null; body: HTMLElement | null }>({ header: null, body: null });
  const [preferred, setPreferred] = useState<number | undefined>();
  const dismiss = useCallback(() => {
    if (!closeFilePreview()) return;
    if (preview.opener?.isConnected) preview.opener.focus({ preventScroll: true });
  }, [preview.opener]);
  const onFullChange = useCallback((full: boolean) => {
    if (!full && !docked) dock();
    else setFilePreviewFull(full);
  }, [docked, dock]);
  // The tab's code: at once when already here; a failed load shows a closable line and the next open tries again.
  const [Pane, setPane] = useState(loadedMediaPane);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Pane) return;
    let live = true;
    loadMediaPane().then((loaded) => { if (live) setPane(() => loaded); }, () => { if (live) { setFailed(true); abandonOpening(); } });
    return () => { live = false; };
  }, [Pane]);
  return (
    <>
      {docked && !away && <FilePane preview={preview} onMediaSlots={setSlots} preferred={preferred} />}
      {failed ? <LoadFailed docked={docked} body={slots.body} onClose={dismiss} /> : Pane && (
      <MediaLoadBoundary docked={docked} body={slots.body} onClose={dismiss}>
        <Pane item={preview.media!} away={away} full={Boolean(preview.full) || !docked} docked={docked} canDock={docked || canDock}
          headerSlot={docked ? slots.header : undefined} sideContainer={docked ? slots.body : undefined}
          onFullChange={onFullChange} onClose={dismiss} autoFocus={Boolean(preview.opener)} origin={preview.opener}
          onPreferredWidth={setPreferred} guardLeave={setPreviewLeaveGuard} />
      </MediaLoadBoundary>
      )}
    </>
  );
}

/** The media tab's code failed to load (offline, an update replaced it): a line in the pane, or a small closable notice
 * over a full view that never had a pane, so nothing around it moves. */
class MediaLoadBoundary extends Component<{ docked: boolean; body: HTMLElement | null; onClose: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <LoadFailed docked={this.props.docked} body={this.props.body} onClose={this.props.onClose} />;
  }
}

/** The line in the pane (with its Close) or the small notice over a full view that never had a pane. */
function LoadFailed({ docked, body, onClose }: { docked: boolean; body: HTMLElement | null; onClose: () => void }) {
  const close = <button type="button" className="ui-icon-button shrink-0" aria-label={t("attach.besideClose")} title={t("attach.besideClose")} onClick={onClose}><X size={14} /></button>;
  if (docked) {
    return body ? createPortal(
      <div role="alert" className="flex items-center gap-2 p-4 text-[13px] text-ink-secondary"><span className="min-w-0 flex-1">{t("media.loadFailed")}</span>{close}</div>,
      body,
    ) : null;
  }
  return createPortal(
    <div role="alertdialog" aria-label={t("media.loadFailed")} className="fixed left-1/2 top-4 z-[70] flex w-max max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 rounded-xl bg-panel px-3 py-2 shadow-2xl">
      <span className="text-[13px] text-ink-secondary">{t("media.loadFailed")}</span>
      {close}
    </div>,
    document.body,
  );
}

function FilePane({ preview, onMediaSlots, preferred }: {
  preview: FilePreview;
  /** Media: the pane is an empty frame (header and body) that the media tab fills; see MediaPreview. */
  onMediaSlots?: (slots: { header: HTMLElement | null; body: HTMLElement | null }) => void;
  preferred?: number;
}) {
  const { dragProps } = useCaptionChrome();
  const { panelWidth, maxWidth, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd, widenTo } = useComputerPanelResize();
  // A surface that wants more room (an editor) widens the pane once; the person can still drag it narrower.
  useEffect(() => { if (preferred) widenTo(preferred); }, [preferred, widenTo]);
  const closeButton = useRef<HTMLButtonElement>(null);
  const aside = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const media = Boolean(onMediaSlots);
  const header = useRef<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  // Published before paint, in the commit that adds the pane: the tab places its stage (and a playing clip) in the same
  // task, so a clip is never out of the page in between (a real browser would pause it).
  useLayoutEffect(() => {
    if (!onMediaSlots) return;
    onMediaSlots({ header: header.current, body: body.current });
    return () => onMediaSlots({ header: null, body: null });
  }, [onMediaSlots]);
  // Closing slides the pane out the way it came in, as the other side panels do.
  useSidePanelLeave(aside);
  // Only a file the person just opened takes the focus; one coming back with its conversation leaves it where it is.
  // Media gives it to its stage instead, where its keys work.
  useEffect(() => { if (preview.opener && !media) closeButton.current?.focus({ preventScroll: true }); }, [preview.opener, media]);
  // Taking focus back must not scroll the transcript away from where the person left it.
  const dismiss = () => {
    if (!closeFilePreview()) return;
    if (preview.opener?.isConnected) preview.opener.focus({ preventScroll: true });
  };
  return (
    <aside ref={aside} aria-label={t("attach.besideAria", { name: preview.name })} data-file-preview={preview.path} style={{ width: panelWidth }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.stopPropagation();
        dismiss();
      }}
      className="animate-sheet-in md:animate-panel-beside-in flex h-full shrink-0 flex-col border-s border-hairline/40 bg-panel [--side-panel-w:min(420px,42vw)] rtl:[--side-panel-toward:-1] motion-reduce:animate-none max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full!">
      {/* The aside stays unpositioned so it can slide out (leaveSidePanel); this layer holds the resize edge. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={separatorRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("computer.resizeAria")}
        aria-valuemin={PANEL_MIN_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={separatorWidth ?? undefined}
        tabIndex={0}
        onKeyDown={onSeparatorKeyDown}
        onPointerDown={(event) => { setDragging(true); onResizeStart(event); }}
        onPointerMove={onResizeMove}
        onPointerUp={(event) => { setDragging(false); onResizeEnd(event); }}
        onPointerCancel={(event) => { setDragging(false); onResizeEnd(event); }}
        className="absolute inset-y-0 start-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/40 focus-visible:bg-accent/60 max-md:hidden"
      />
      {media ? (
        <header {...dragProps} ref={header} className="ms-1.5 flex items-center gap-1 py-2.5 ps-2.5 pe-3" />
      ) : <header {...dragProps} className="ms-1.5 flex items-center gap-1 py-2.5 ps-2.5 pe-3">
        <h2 dir="auto" title={preview.name} className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{preview.kind === "changes" ? t("changes.title", { name: preview.name }) : preview.name}</h2>
        <button ref={closeButton} type="button" className="ui-icon-button shrink-0" aria-label={t("attach.besideClose")} title={t("attach.besideClose")} onClick={dismiss}><X size={16} /></button>
      </header>}
      {/* An HTML file's frame swallows the pointer, so the resize drag would stop the moment it crossed the page. */}
      <div ref={body} className={cn("ms-1.5 flex min-h-0 flex-1 flex-col overflow-auto px-3 pb-3", dragging && "pointer-events-none")}>
        {!media && <FilePreviewContent kind={preview.kind} path={preview.path} shownPath={preview.shownPath} name={preview.name} message={preview.message} original={preview.original} fill />}
      </div>
      </div>
    </aside>
  );
}
