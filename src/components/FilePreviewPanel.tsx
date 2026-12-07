import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";

import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { useAppPreview } from "@/lib/app-preview";
import { cn } from "@/lib/cn";
import { closeFilePreview, dockFilePreview, forgetFilePreviews, moveFilePreview, setFilePreviewFull, useFilePreview, type FilePreview } from "@/lib/file-preview";
import { t } from "@/lib/i18n";
import { useRoomPanel } from "@/lib/room-panel";
import { SIDEBAR_AND_PANEL_FIT, useMediaQuery } from "@/lib/use-media-query";
import { useOptionalStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useSidePanelLeave } from "./bot-panel/side-panel";
import { PANEL_MIN_WIDTH, useComputerPanelResize } from "./computer-panel-resize";
import { FilePreviewContent } from "./HtmlFilePreview";

/** A file from a message, beside the conversation where the Computer panel sits, so the transcript and the message box
 * stay in reach while it is open. It gives way when another panel takes that side, and when the chat changes it goes with
 * its conversation, back on screen when the person returns there. */
export function FilePreviewPanel({ threadId }: { threadId: string | undefined }) {
  const preview = useFilePreview();
  const appPreview = useAppPreview();
  const roomPanel = useRoomPanel();
  const { otherOpen, activeView } = useStoreSelector((s) => ({
    otherOpen: s.computerOpen || s.settingsOpen || s.inspectorOpen || s.activityOpen || Boolean(s.forkPanel),
    activeView: s.activeView,
  }), sameFields);
  const otherPanel = otherOpen || appPreview !== null || roomPanel !== null;
  const hadOtherPanel = useRef(otherPanel);
  useEffect(() => {
    if (otherPanel && !hadOtherPanel.current) closeFilePreview();
    hadOtherPanel.current = otherPanel;
  }, [otherPanel]);
  const shownThread = useRef(threadId);
  useEffect(() => {
    if (shownThread.current === threadId) return;
    moveFilePreview(shownThread.current, threadId, !hadOtherPanel.current);
    shownThread.current = threadId;
  }, [threadId]);
  useEffect(() => forgetFilePreviews, []);
  const wide = useMediaQuery(SIDEBAR_AND_PANEL_FIT, false);
  const store = useOptionalStoreRef();
  if (!preview || activeView !== "chat") return null;
  const key = `${preview.message.threadId}:${preview.message.messageId}:${preview.path}`;
  // Media opened straight into full view: only the full view, no pane mounted behind it, whatever else is open.
  if (preview.media && preview.docked === false) {
    const dismiss = () => {
      closeFilePreview();
      if (preview.opener?.isConnected) preview.opener.focus({ preventScroll: true });
    };
    return (
      <FilePreviewContent key={key} kind={preview.kind} path={preview.path} name={preview.name} message={preview.message} media={preview.media} full onClose={dismiss}
        mediaHost={{ docked: false, canDock: Boolean(preview.besideOk && wide && store), onFullChange: (full) => { if (!full && store) dockFilePreview(store.dispatch); }, autoFocus: Boolean(preview.opener), origin: preview.opener }} />
    );
  }
  if (otherPanel) return null;
  return <FilePane key={key} preview={preview} />;
}

function FilePane({ preview }: { preview: FilePreview }) {
  const { dragProps } = useCaptionChrome();
  const { panelWidth, maxWidth, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd } = useComputerPanelResize();
  const closeButton = useRef<HTMLButtonElement>(null);
  const aside = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const [mediaHeader, setMediaHeader] = useState<HTMLElement | null>(null);
  const [preferred, setPreferred] = useState<number | undefined>();
  const media = Boolean(preview.media);
  // Closing slides the pane out the way it came in, as the other side panels do.
  useSidePanelLeave(aside);
  // Only a file the person just opened takes the focus; one coming back with its conversation leaves it where it is.
  // Media gives it to its stage instead, where its keys work.
  useEffect(() => { if (preview.opener && !media) closeButton.current?.focus({ preventScroll: true }); }, [preview.opener, media]);
  const onFullChange = useCallback((full: boolean) => setFilePreviewFull(full), []);
  // Taking focus back must not scroll the transcript away from where the person left it.
  const dismiss = () => {
    closeFilePreview();
    if (preview.opener?.isConnected) preview.opener.focus({ preventScroll: true });
  };
  return (
    <aside ref={aside} aria-label={t("attach.besideAria", { name: preview.name })} data-file-preview={preview.path} style={{ width: preferred ? Math.min(maxWidth, Math.max(panelWidth, preferred)) : panelWidth }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.stopPropagation();
        dismiss();
      }}
      className="animate-panel-in flex h-full shrink-0 flex-col border-s border-hairline/40 bg-panel motion-reduce:animate-none max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full!">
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
        <header {...dragProps} ref={setMediaHeader} className="ms-1.5 flex items-center gap-1 py-2.5 ps-2.5 pe-3" />
      ) : <header {...dragProps} className="ms-1.5 flex items-center gap-1 py-2.5 ps-2.5 pe-3">
        <h2 dir="auto" title={preview.name} className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{preview.kind === "changes" ? t("changes.title", { name: preview.name }) : preview.name}</h2>
        <button ref={closeButton} type="button" className="ui-icon-button shrink-0" aria-label={t("attach.besideClose")} title={t("attach.besideClose")} onClick={dismiss}><X size={16} /></button>
      </header>}
      {/* An HTML file's frame swallows the pointer, so the resize drag would stop the moment it crossed the page. */}
      <div className={cn("ms-1.5 flex min-h-0 flex-1 flex-col overflow-auto px-3 pb-3", dragging && "pointer-events-none")}>
        <FilePreviewContent kind={preview.kind} path={preview.path} shownPath={preview.shownPath} name={preview.name} message={preview.message} original={preview.original} media={preview.media} full={preview.full} onClose={dismiss} fill
          mediaHost={{ headerSlot: mediaHeader, onFullChange, autoFocus: Boolean(preview.opener), origin: preview.opener, onPreferredWidth: setPreferred }} />
      </div>
      </div>
    </aside>
  );
}
