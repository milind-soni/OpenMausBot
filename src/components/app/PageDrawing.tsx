// The page a bot is writing, drawn as it writes it: in a card of its own at the foot of the chat while the page is new,
// or over the page it changes.
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Maximize2, X } from "lucide-react";

import { appVersion } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { askForPage, onPageOpened, openPageFor } from "@/lib/open-page";
import { DRAFT_LINGER_MS, pageDraft, usePageDraft, type PageDraft } from "@/state/page-drafts";
import type { AppDocument } from "../../../shared/app";
import type { CanvasState } from "../../../shared/app-frame/canvas";
import { designToolsMessage } from "../../../shared/app-frame/design";
import { botHtmlDocument } from "../../../shared/app-frame/document";
import { drawMessage, type DrawRequest } from "../../../shared/app-frame/draw";
import { APP_SURFACE, PAGE_PREVIEW_HEIGHT } from "./AppChrome";
import type { AppFrameHandle } from "./AppFrame";
import { CanvasZoomControls } from "./CanvasZoom";
import { mountAppFrame } from "./app-frame-host";
import { appHostContext, appThemeContext } from "./app-host-context";
import { changedBoards, pageOf } from "./design-files";
import { usePageCanvas, type PageCanvas } from "./page-canvas";
import drawSource from "./draw-live.js?raw";

const refused = () => Promise.reject(new Error("a page still being drawn asks for nothing"));

/** A frame that holds only what the bot has written so far. Security: none of the page's scripts reach it. */
function useDrawingFrame(draft: PageDraft, botName: string, options: { title: string; still?: boolean; over?: AppDocument; from?: CanvasState | null }): { box: MutableRefObject<HTMLDivElement | null>; canvas: PageCanvas } {
  const box = useRef<HTMLDivElement | null>(null);
  const handle = useRef<AppFrameHandle | null>(null);
  const [ready, setReady] = useState(false);
  const { title, still = false } = options;
  // What the drawing starts from stays as it was when the drawing began.
  const [over] = useState(options.over);
  const [from] = useState(options.from);
  const doc = useMemo(() => botHtmlDocument({ messageId: `drawing-${draft.itemId}`, rev: 0, html: "" }), [draft.itemId]);
  const say = (request: Omit<DrawRequest, "by">) => handle.current?.iframe?.contentWindow?.postMessage(drawMessage({ ...request, by: botName }), "*");
  const latest = useRef({ title, say });
  latest.current = { title, say };
  useEffect(() => {
    const container = box.current;
    if (!container) return;
    const host = mountAppFrame({
      container, doc, title: latest.current.title, height: container.clientHeight || 300, fill: true, hostVersion: appVersion(),
      hostContext: appHostContext({ width: container.clientWidth || 600, maxHeight: container.clientHeight || 600 }),
      adapter: { callRpc: refused, sendMessage: refused, openLink: refused, setContext: refused, resize: () => {}, teardownRequested: () => {} },
    });
    host.iframe.tabIndex = -1;
    handle.current = { teardown: () => host.teardown(), iframe: host.iframe };
    const loaded = () => {
      host.iframe.contentWindow?.postMessage(designToolsMessage(drawSource, "draw"), "*");
      if (over) {
        const page = pageOf(over.srcdoc);
        latest.current.say({ html: page.documentElement.outerHTML, base: true });
      }
      setReady(true);
    };
    host.iframe.addEventListener("load", loaded, { once: true });
    const skin = new MutationObserver(() => host.contextChanged(appThemeContext()));
    skin.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin"] });
    return () => {
      skin.disconnect();
      handle.current = null;
      setReady(false);
      host.destroy();
    };
  }, [doc, over]);
  const canvas = usePageCanvas(handle, doc, { still, from: from ?? null });
  const { html, add, done } = draft;
  useEffect(() => { if (ready) latest.current.say({ html, ...(add ? { add } : {}), ...(done ? { done } : {}) }); }, [ready, html, add, done]);
  return { box, canvas };
}

const BUTTON = "flex size-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus touch:size-10";

function Drawing({ draft, botName, title, still, over, from, children }: { draft: PageDraft; botName: string; title: string; still?: boolean; over?: AppDocument; from?: CanvasState | null; children?(canvas: PageCanvas): ReactNode }) {
  const { box, canvas } = useDrawingFrame(draft, botName, { title, ...(still ? { still } : {}), ...(over ? { over } : {}), ...(from ? { from } : {}) });
  return <>{children?.(canvas)}<div ref={box} data-page-drawing={draft.appId ?? "new"} inert={still || undefined} className="min-h-0 w-full flex-1 bg-app" /></>;
}

/** Over the page the bot is changing, until the changed page is there to show. */
export function DrawingOver({ draft, botName, title, doc, still, from, onHide }: { draft: PageDraft; botName: string; title: string; doc: AppDocument; still?: boolean; from?: CanvasState | null; onHide?(): void }) {
  return (
    <div className="absolute inset-0 z-20 flex flex-col">
      <Drawing key={draft.itemId} draft={draft} botName={botName} title={title} over={doc} {...(still ? { still } : {})} {...(from ? { from } : {})} />
      {onHide && (
        <div className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center">
          <div className="popover-surface pointer-events-auto flex items-center gap-2 rounded-xl py-1.5 pe-1.5 ps-3 text-[13px] leading-[18px] text-ink">
            <span role="status">{t("design.drawing", { bot: botName })}</span>
            <button type="button" onClick={onHide} className="ui-pill">{t("design.drawingHide")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The new page the bot is writing, until its own card is in the chat. */
export function PageDraftCard({ threadId, botName, pane }: { threadId: string; botName: string; pane: HTMLElement | null }) {
  const draft = usePageDraft(threadId);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [held, setHeld] = useState<PageDraft | null>(null);
  const fresh = draft && !draft.appId ? draft : null;
  const shownAs = fresh?.shownAs;
  const open = Boolean(fresh && openFor === fresh.itemId);
  // The large view hands over to the page itself, and stays until that is open.
  useEffect(() => {
    if (!open || !shownAs || !fresh) return;
    setHeld(fresh);
    askForPage(threadId, shownAs);
    const settle = () => { if (openPageFor(threadId)?.appId === shownAs) setHeld(null); };
    const off = onPageOpened(settle);
    const timer = setTimeout(() => setHeld(null), DRAFT_LINGER_MS * 2);
    return () => { off(); clearTimeout(timer); };
    // Once per page: the draft's own changes do not ask again.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [open, shownAs, threadId]);
  const large = open ? fresh : held;
  if (!fresh && !large) return null;
  const title = (large ?? fresh)?.title ?? t("chat.preview.kind");
  return (
    <>
      {fresh && !shownAs && (
        <div data-page-draft role="group" aria-label={t("design.drawingPage", { bot: botName, title })} className="w-full max-w-[560px] text-start">
          <div className={APP_SURFACE}>
            <div className="flex flex-col" style={{ height: PAGE_PREVIEW_HEIGHT }}>{!open && <Drawing key={fresh.itemId} draft={fresh} botName={botName} title={title} still />}</div>
            <div className="flex min-h-18 items-center gap-3 border-t border-ink/[0.08] px-5 py-4">
              <div className="min-w-0 flex-1">
                <div title={title} className="truncate text-sm font-medium leading-[18px] text-ink"><bdi dir="auto">{title}</bdi></div>
                <div role="status" className="truncate text-[13px] leading-[18px] text-ink-secondary">{t("design.drawing", { bot: botName })}</div>
              </div>
              {pane && <button type="button" data-page-draft-open aria-pressed={open} aria-label={t(open ? "chat.preview.closePage" : "chat.preview.openPage")} title={t(open ? "chat.preview.closePage" : "chat.preview.openPage")}
                onClick={() => setOpenFor(open ? null : fresh.itemId)} className={BUTTON}>{open ? <X aria-hidden="true" size={16} /> : <Maximize2 aria-hidden="true" size={14} />}</button>}
            </div>
          </div>
        </div>
      )}
      {large && pane && createPortal(
        <div role="region" aria-label={title} data-page-draft-pane className="absolute inset-x-0 top-0 bottom-[var(--page-pane-bottom,0px)] flex flex-col bg-panel pt-[var(--glass-top,0px)]">
          <Drawing key={large.itemId} draft={large} botName={botName} title={title}>
            {(canvas) => (
              <div className="flex min-h-7 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-b border-hairline/40 px-4 py-3">
                <div className="min-w-32 flex-1 truncate text-[15px] font-semibold text-ink" title={title}><bdi dir="auto">{title}</bdi></div>
                <span role="status" className="text-[13px] leading-[18px] text-ink-secondary">{t("design.drawing", { bot: botName })}</span>
                {canvas.state && <CanvasZoomControls zoom={canvas.state.zoom} onZoom={canvas.zoom} />}
                <button type="button" aria-label={t("chat.preview.closePage")} title={t("chat.preview.closePage")} onClick={() => { setOpenFor(null); setHeld(null); }} className={BUTTON}><X aria-hidden="true" size={16} /></button>
              </div>
            )}
          </Drawing>
        </div>, pane)}
    </>
  );
}

/** Shows the bot's cursor at what its new version changed, when that version came whole and nobody saw it drawn. */
export function useVisitChanges(args: { handle: MutableRefObject<AppFrameHandle | null>; doc: AppDocument; ready: boolean; threadId: string; botName: string; byPerson: boolean }): void {
  const { handle, doc, ready, threadId, botName, byPerson } = args;
  const before = useRef(doc);
  const newest = useRef(doc.rev);
  const due = useRef<number[]>([]);
  if (before.current !== doc) {
    const was = before.current;
    before.current = doc;
    // Stepping through the versions a page already had shows nothing new.
    const fresh = was.messageId === doc.messageId && doc.rev > newest.current;
    newest.current = Math.max(newest.current, doc.rev);
    due.current = fresh && !byPerson && pageDraft(threadId)?.appId !== doc.messageId ? changedBoards(was.srcdoc, doc.srcdoc) : [];
  }
  useEffect(() => {
    const target = handle.current?.iframe?.contentWindow;
    if (!ready || !target || !due.current.length) return;
    const visit = due.current;
    due.current = [];
    target.postMessage(designToolsMessage(drawSource, "draw"), "*");
    target.postMessage(drawMessage({ visit, by: botName }), "*");
  }, [handle, doc, ready, botName]);
}
